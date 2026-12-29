import { createSynthResources } from './audio-synthesis.js';
import { createEventResources } from './audio-events.js';

// Synthesizes every sound buffer off the main thread, where it would freeze the game for about half a second.
// Workers have no AudioContext: the synthesis runs against this stand-in and audio-system.js wraps the samples in
// real AudioBuffers.
class SampleContext {
  constructor(sampleRate) {
    this.sampleRate = sampleRate;
    this.transfer = [];
  }

  createBuffer(channelCount, length, sampleRate) {
    const channels = Array.from({ length: channelCount }, () => new Float32Array(length));
    for (const channel of channels) this.transfer.push(channel.buffer);
    // Structured cloning drops the prototype, and with it getChannelData
    return Object.assign(Object.create({ getChannelData: (i) => channels[i] }), { channels, length, sampleRate });
  }

  createPeriodicWave(real, imaginary) {
    return { real, imaginary };
  }
}

self.onmessage = ({ data: sampleRate }) => {
  const context = new SampleContext(sampleRate);
  const resources = createEventResources(context, createSynthResources(context));
  self.postMessage(resources, context.transfer);
};
