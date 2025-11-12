import { Component, OnDestroy, AfterViewInit, ViewChild, ElementRef, HostListener, Inject, PLATFORM_ID, NgZone } from '@angular/core';
import { CommonModule, isPlatformBrowser } from '@angular/common';
import {
  Input,
  BlobSource,
  CanvasSink,
  AudioBufferSink,
  WrappedCanvas,
  WrappedAudioBuffer,
  ALL_FORMATS,
} from 'mediabunny';

@Component({
  selector: 'app-video-player',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './video-player.component.html',
  styleUrls: ['./video-player.component.css'],
})
export class VideoPlayerComponent implements AfterViewInit, OnDestroy {
  @ViewChild('playerContainer') playerContainerRef!: ElementRef<HTMLDivElement>;
  @ViewChild('canvasElement') canvasElementRef!: ElementRef<HTMLCanvasElement>;
  @ViewChild('progressBarContainer') progressBarContainerRef!: ElementRef<HTMLDivElement>;
  @ViewChild('volumeBarContainer') volumeBarContainerRef!: ElementRef<HTMLDivElement>;

  // --- UI State ---
  isLoading = false;
  fileName: string | null = null;
  error: string | null = null;
  warning: string | null = null;
  isPlaying = false;
  isReadyToPlay = false;
  totalDuration = 0;
  currentTime = 0;
  volume = 0.7;
  isMuted = false;

  // --- Engine Internals ---
  private readonly isBrowser: boolean;
  private canvasContext!: CanvasRenderingContext2D;
  private audioContext: AudioContext | null = null;
  private gainNode: GainNode | null = null;
  private videoSink: CanvasSink | null = null;
  private audioSink: AudioBufferSink | null = null;

  private audioContextStartTime = 0;
  private playbackTimeAtStart = 0;
  
  private videoFrameIterator: AsyncGenerator<WrappedCanvas, void> | null = null;
  private audioBufferIterator: AsyncGenerator<WrappedAudioBuffer, void> | null = null;
  private nextFrame: WrappedCanvas | null = null;
  private queuedAudioNodes = new Set<AudioBufferSourceNode>();

  private asyncId = 0;
  private isDraggingProgress = false;

  constructor(
    @Inject(PLATFORM_ID) platformId: object,
    private zone: NgZone
  ) {
    this.isBrowser = isPlatformBrowser(platformId);
  }

  ngAfterViewInit(): void {
    if (this.isBrowser) {
      // The render loop runs perpetually in the background, outside of Angular's zone.
      this.zone.runOutsideAngular(() => {
        this.renderLoop();
      });
    }
  }

  onFileSelected(event: Event): void {
    if (!this.isBrowser) return;
    const file = (event.target as HTMLInputElement).files?.[0];
    if (file) this.initMediaPlayer(file);
  }

  async initMediaPlayer(resource: File): Promise<void> {
    // Invalidate old async operations and reset state
    this.asyncId++;
    await this.cleanupPlayback();
    this.isLoading = true;
    this.fileName = resource.name;

    try {
      const input = new Input({ source: new BlobSource(resource), formats: ALL_FORMATS });
      this.totalDuration = await input.computeDuration();
      let videoTrack = await input.getPrimaryVideoTrack();
      let audioTrack = await input.getPrimaryAudioTrack();
      
      this.canvasContext = this.canvasElementRef.nativeElement.getContext('2d')!;
      if (videoTrack) {
        this.canvasElementRef.nativeElement.width = videoTrack.displayWidth;
        this.canvasElementRef.nativeElement.height = videoTrack.displayHeight;
        this.videoSink = new CanvasSink(videoTrack, { poolSize: 2 }); // Use a small pool size like the demo
      }

      if (audioTrack) {
        const Ctx = window.AudioContext || (window as any).webkitAudioContext;
        this.audioContext = new Ctx({ sampleRate: audioTrack.sampleRate });
        this.gainNode = this.audioContext.createGain();
        this.gainNode.connect(this.audioContext.destination);
        this.updateVolume();
        this.audioSink = new AudioBufferSink(audioTrack);
      }
      
      this.isReadyToPlay = true;
      await this.startVideoIterator();
      
      // Auto-play if the browser allows it
      if (this.audioContext?.state === 'running') {
        this.play();
      }

    } catch (e: any) {
      this.error = e.message;
    } finally {
      this.isLoading = false;
    }
  }

  togglePlay(): void {
    if (this.isPlaying) this.pause();
    else this.play();
  }

  async play(): Promise<void> {
    if (!this.isReadyToPlay || this.isPlaying) return;
    if (this.getPlaybackTime() >= this.totalDuration && this.totalDuration > 0) {
      await this.seekToTime(0);
    }
    
    await this.audioContext?.resume();
    this.audioContextStartTime = this.audioContext?.currentTime ?? 0;
    this.isPlaying = true;

    if (this.audioSink) {
      await this.audioBufferIterator?.return();
      this.audioBufferIterator = this.audioSink.buffers(this.getPlaybackTime());
      this.runAudioIterator();
    }
  }

  pause(): void {
    if (!this.isPlaying) return;
    this.playbackTimeAtStart = this.getPlaybackTime();
    this.isPlaying = false;
    
    this.audioBufferIterator?.return();
    this.audioBufferIterator = null;

    this.queuedAudioNodes.forEach(node => { try { node.stop(); } catch(e) {} });
    this.queuedAudioNodes.clear();
    // Use suspend() for pausing, not close()
    this.audioContext?.suspend();
  }

  private getPlaybackTime = (): number => {
    if (this.isPlaying && this.audioContext) {
      return (this.audioContext.currentTime - this.audioContextStartTime) + this.playbackTimeAtStart;
    }
    return this.playbackTimeAtStart;
  }

  /** The perpetual "Consumer" loop. */
  private renderLoop = (): void => {
    if (this.isReadyToPlay) {
      const playbackTime = this.getPlaybackTime();
      if (playbackTime >= this.totalDuration && this.totalDuration > 0) {
        this.pause();
        this.playbackTimeAtStart = this.totalDuration;
      }

      // Check if the current playback time has caught up to the next frame
      if (this.nextFrame && this.nextFrame.timestamp <= playbackTime) {
        if (this.nextFrame.canvas.width > 0) {
          this.canvasContext.clearRect(0, 0, this.canvasElementRef.nativeElement.width, this.canvasElementRef.nativeElement.height);
          this.canvasContext.drawImage(this.nextFrame.canvas, 0, 0);
        }
        this.nextFrame = null;

        // Request the next frame in the background
        this.updateNextFrame();
      }

      // Safely update the UI inside Angular's zone
      if (!this.isDraggingProgress) {
        this.zone.run(() => this.currentTime = playbackTime);
      }
    }
    
    requestAnimationFrame(this.renderLoop);
  }

  /** The video "Producer". Fetches frames just-in-time. */
  private async updateNextFrame(): Promise<void> {
    if (!this.videoFrameIterator) return;
    const currentAsyncId = this.asyncId;

    while (true) {
      const result = await this.videoFrameIterator.next();
      if (result.done || currentAsyncId !== this.asyncId) break;
      
      const newNextFrame = result.value;
      const playbackTime = this.getPlaybackTime();

      if (newNextFrame.timestamp <= playbackTime) {
        // This frame is in the past, draw it immediately and keep looking
        if (newNextFrame.canvas.width > 0) {
          this.canvasContext.clearRect(0, 0, this.canvasElementRef.nativeElement.width, this.canvasElementRef.nativeElement.height);
          this.canvasContext.drawImage(newNextFrame.canvas, 0, 0);
        }
      } else {
        // This frame is in the future, save it and stop.
        this.nextFrame = newNextFrame;
        break;
      }
    }
  }

  /** The audio "Producer". */
  private async runAudioIterator(): Promise<void> {
    if (!this.audioBufferIterator || !this.audioContext || !this.gainNode) return;
    const currentAsyncId = this.asyncId;
    
    for await (const { buffer, timestamp } of this.audioBufferIterator) {
      if (currentAsyncId !== this.asyncId) break;

      const node = this.audioContext.createBufferSource();
      node.buffer = buffer;
      node.connect(this.gainNode);
      
      const startTimestamp = this.audioContextStartTime + timestamp - this.playbackTimeAtStart;
      if (startTimestamp >= this.audioContext.currentTime) {
          node.start(startTimestamp);
      } else {
          node.start(this.audioContext.currentTime, this.audioContext.currentTime - startTimestamp);
      }
      
      this.queuedAudioNodes.add(node);
      node.onended = () => this.queuedAudioNodes.delete(node);

      if (timestamp - this.getPlaybackTime() >= 1) {
          await new Promise<void>(resolve => {
              const id = setInterval(() => {
                  if (timestamp - this.getPlaybackTime() < 1 || currentAsyncId !== this.asyncId) {
                      clearInterval(id);
                      resolve();
                  }
              }, 100);
          });
      }
    }
  }
  
  /** Primes the first frames for display. */
  private async startVideoIterator(): Promise<void> {
    if (!this.videoSink) return;
    this.asyncId++;

    await this.videoFrameIterator?.return();
    this.videoFrameIterator = this.videoSink.canvases(this.getPlaybackTime());

    const firstFrame = (await this.videoFrameIterator.next()).value ?? null;
    const secondFrame = (await this.videoFrameIterator.next()).value ?? null;
    this.nextFrame = secondFrame;

    if (firstFrame && firstFrame.canvas.width > 0) {
      this.canvasContext.clearRect(0, 0, this.canvasElementRef.nativeElement.width, this.canvasElementRef.nativeElement.height);
      this.canvasContext.drawImage(firstFrame.canvas, 0, 0);
    }
    this.currentTime = this.getPlaybackTime();
  }

  async seekToTime(seconds: number): Promise<void> {
    const wasPlaying = this.isPlaying;
    if (wasPlaying) this.pause();

    this.playbackTimeAtStart = seconds;
    await this.startVideoIterator();
    
    if (wasPlaying) this.play();
  }
  
  onProgressPointerDown(event: PointerEvent): void {
    if (!this.isBrowser) return;
    this.isDraggingProgress = true;
    this.progressBarContainerRef.nativeElement.setPointerCapture(event.pointerId);
    this.updateProgressFromEvent(event);
  }

  @HostListener('window:pointermove', ['$event'])
  onWindowPointerMove(event: PointerEvent): void {
    if (this.isDraggingProgress) this.updateProgressFromEvent(event);
  }

  @HostListener('window:pointerup', ['$event'])
  onWindowPointerUp(event: PointerEvent): void {
    if (this.isDraggingProgress) {
      this.isDraggingProgress = false;
      this.progressBarContainerRef.nativeElement.releasePointerCapture(event.pointerId);
      this.seekToTime(this.currentTime);
    }
  }
  
  private updateProgressFromEvent(event: PointerEvent): void {
      const rect = this.progressBarContainerRef.nativeElement.getBoundingClientRect();
      const completion = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
      this.currentTime = completion * this.totalDuration;
  }

  updateVolume(event?: PointerEvent): void {
    if (event) {
      const rect = this.volumeBarContainerRef.nativeElement.getBoundingClientRect();
      this.volume = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
      this.isMuted = false;
    }
    if (this.gainNode) {
      this.gainNode.gain.value = this.isMuted ? 0 : this.volume ** 2;
    }
  }

  toggleMute(): void {
    this.isMuted = !this.isMuted;
    this.updateVolume();
  }

  toggleFullscreen(): void {
    if (!this.isBrowser) return;
    if (document.fullscreenElement) document.exitFullscreen();
    else this.playerContainerRef.nativeElement.requestFullscreen();
  }

  async cleanupPlayback(): Promise<void> {
    this.pause();
    await this.videoFrameIterator?.return();
    await this.audioBufferIterator?.return();
    await this.audioContext?.close();
    
    this.isReadyToPlay = false;
    this.fileName = null;
    this.error = null;
    this.warning = null;
    this.totalDuration = 0;
    this.currentTime = 0;
    this.playbackTimeAtStart = 0;
    this.nextFrame = null;
    this.videoFrameIterator = null;
    this.audioBufferIterator = null;
    this.audioContext = null;
  }

  ngOnDestroy(): void {
    if (this.isBrowser) {
        this.cleanupPlayback();
    }
  }

  formatTime(seconds: number): string {
    if (isNaN(seconds) || seconds < 0) return '00:00';
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
}