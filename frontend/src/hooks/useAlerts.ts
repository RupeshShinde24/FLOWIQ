import { useEffect, useRef } from 'react';
import type { SignalPayload } from '../types/terminal';

interface WebkitAudioWindow extends Window {
  webkitAudioContext?: typeof AudioContext;
}

export function useAlerts(signal: SignalPayload | null): void {
  const prevSignalRef = useRef<SignalPayload | null>(null);

  useEffect(() => {
    if ('Notification' in window && Notification.permission === 'default') {
      void Notification.requestPermission();
    }
  }, []);

  useEffect(() => {
    if (!signal) {
      prevSignalRef.current = null;
      return;
    }

    const prev = prevSignalRef.current;
    const isNewSignal =
      !prev ||
      prev.generated_at !== signal.generated_at ||
      prev.direction !== signal.direction ||
      prev.entry !== signal.entry;

    if (isNewSignal) {
      playBeep(signal.direction);

      if ('Notification' in window && Notification.permission === 'granted') {
        try {
          new Notification(`${signal.direction} Signal: ${signal.instrument}`, {
            body: `Entry: ${signal.entry}\nSL: ${signal.sl}\nTP: ${signal.tp}\n\n${signal.evidence}`,
          });
        } catch (err) {
          console.error('Desktop notification failed:', err);
        }
      }
    }

    prevSignalRef.current = signal;
  }, [signal]);
}

function playBeep(direction: string): void {
  try {
    const win = window as WebkitAudioWindow;
    const AudioCtx = window.AudioContext ?? win.webkitAudioContext;
    if (!AudioCtx) return;

    const audioCtx = new AudioCtx();
    const oscillator = audioCtx.createOscillator();
    const gainNode = audioCtx.createGain();

    oscillator.type = 'sine';
    oscillator.frequency.value = direction.toUpperCase() === 'BUY' ? 880 : 440;

    const now = audioCtx.currentTime;
    gainNode.gain.setValueAtTime(0.1, now);
    gainNode.gain.exponentialRampToValueAtTime(0.001, now + 0.5);

    oscillator.connect(gainNode);
    gainNode.connect(audioCtx.destination);

    oscillator.start(now);
    oscillator.stop(now + 0.5);

    oscillator.onended = () => {
      void audioCtx.close();
    };
  } catch (err) {
    console.error('Audio play failed:', err);
  }
}