class AudioService {
  private ctx: AudioContext | null = null;
  private buffers: Record<string, AudioBuffer> = {};
  private isPreloading = false;
  private speechSource: AudioBufferSourceNode | null = null;
  /** A "change coming" chime held back while the coach is speaking, with its latest useful time. */
  private heldNotificationUntilMs: number | null = null;
  private heldNotificationTimer: ReturnType<typeof setTimeout> | null = null;

  async init() {
    if (typeof window === 'undefined') return;
    
    // Initialize AudioContext if not exists (must be called from user gesture)
    if (!this.ctx) {
      const AudioContextClass =
        window.AudioContext ||
        (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (AudioContextClass) {
        this.ctx = new AudioContextClass();
      }
    }

    if (this.ctx && this.ctx.state === 'suspended') {
      await this.ctx.resume();
    }

    // Only preload once
    if (!this.isPreloading && this.ctx) {
      this.isPreloading = true;
      try {
        await Promise.all([
          this.loadBuffer('notification', '/notification.mp3'),
          this.loadBuffer('coachMessage', '/coach-message.mp3'),
          this.loadBuffer('accelerate', '/accelerate.mp3'),
          this.loadBuffer('brake', '/brake.mp3')
        ]);
        console.log("Audio files prebuffered successfully.");
      } catch (e) {
        console.error("Error prebuffering audio files:", e);
        this.isPreloading = false;
      }
    }
  }

  private async loadBuffer(name: string, url: string) {
    if (!this.ctx) return;
    const response = await fetch(url);
    const arrayBuffer = await response.arrayBuffer();
    const audioBuffer = await this.ctx.decodeAudioData(arrayBuffer);
    this.buffers[name] = audioBuffer;
  }

  private playBuffer(name: string) {
    if (!this.ctx) {
      this.init();
      return; // Will play next time if called before init
    }
    
    if (this.ctx.state === 'suspended') {
      this.ctx.resume();
    }

    const buffer = this.buffers[name];
    if (buffer) {
      const source = this.ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(this.ctx.destination);
      source.start(0);
    } else if (!this.isPreloading) {
      // If we somehow missed preloading, try again
      this.init();
    }
  }

  /** Decodes coach speech ahead of time, so playback can start without delay. */
  async decodeSpeech(arrayBuffer: ArrayBuffer): Promise<AudioBuffer | null> {
    await this.init();
    if (!this.ctx) return null;
    return this.ctx.decodeAudioData(arrayBuffer.slice(0));
  }

  /** Plays decoded coach speech, replacing any speech that is still playing. */
  playSpeechBuffer(audioBuffer: AudioBuffer) {
    if (!this.ctx) return;
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
    this.stopCoachSpeech();
    const source = this.ctx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(this.ctx.destination);
    this.speechSource = source;
    source.onended = () => {
      if (this.speechSource === source) {
        this.speechSource = null;
        this.releaseHeldNotification();
      }
      source.disconnect();
    };
    source.start(0);
  }

  async playArrayBuffer(arrayBuffer: ArrayBuffer, shouldPlay?: () => boolean) {
    const audioBuffer = await this.decodeSpeech(arrayBuffer);
    if (!audioBuffer) return;
    if (shouldPlay && !shouldPlay()) return;
    this.playSpeechBuffer(audioBuffer);
  }

  stopCoachSpeech() {
    if (!this.speechSource) return;
    const source = this.speechSource;
    this.speechSource = null;
    try {
      source.stop();
    } catch {
      // The source may have ended between the check and stop().
    }
    source.disconnect();
    this.releaseHeldNotification();
  }

  /**
   * The "power change coming" chime. While the coach is speaking it waits for the
   * speech to end instead of playing over the words, and is dropped if it would
   * come later than `latestInMs` (the change itself has its own sound).
   */
  playNotification(latestInMs?: number) {
    if (!this.speechSource) {
      this.playBuffer('notification');
      return;
    }
    this.heldNotificationUntilMs =
      performance.now() + (typeof latestInMs === 'number' ? Math.max(0, latestInMs) : 10_000);
  }

  private releaseHeldNotification() {
    const until = this.heldNotificationUntilMs;
    this.heldNotificationUntilMs = null;
    if (until === null) return;
    if (this.heldNotificationTimer) clearTimeout(this.heldNotificationTimer);
    // A short pause so the chime doesn't sound like part of the sentence.
    const gapMs = 300;
    if (performance.now() + gapMs > until) return;
    this.heldNotificationTimer = setTimeout(() => {
      this.heldNotificationTimer = null;
      if (this.speechSource) {
        // New speech started right away: keep waiting for that one to end.
        this.heldNotificationUntilMs = until;
        return;
      }
      this.playBuffer('notification');
    }, gapMs);
  }

  playCoachMessage() {
    this.playBuffer('coachMessage');
  }

  playAcceleration() {
    this.playBuffer('accelerate');
  }

  playDeceleration() {
    this.playBuffer('brake');
  }
}

export const audioService = new AudioService();
