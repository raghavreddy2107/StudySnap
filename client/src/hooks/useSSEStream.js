// Resumable stream: reconnects with Last-Event-ID and checks the database between tries.
import { useState, useRef, useCallback, useEffect } from 'react';
import api from '../api/axiosInstance.js';

const API_URL = import.meta.env.VITE_API_URL || 'http://localhost:5000';
const INITIAL = { streamedText: '', isStreaming: false, isDone: false, error: null };
const GIVE_UP_MS = 20 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const useSSEStream = () => {
  const [state, setState] = useState(INITIAL);
  const abortRef = useRef(null);

  const stopStream = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setState((s) => ({ ...s, isStreaming: false }));
  }, []);

  const reset = useCallback(() => { stopStream(); setState(INITIAL); }, [stopStream]);

  useEffect(() => () => abortRef.current?.abort(), []);

  const startStream = useCallback(async (summaryId) => {
    abortRef.current?.abort();
    const session = new AbortController();
    abortRef.current = session;
    setState({ ...INITIAL, isStreaming: true });

    let lastId = null;
    let run = 0;
    let text = '';
    let failures = 0;
    const deadline = Date.now() + GIVE_UP_MS;

    const finish = (patch) => {
      if (session.signal.aborted) return;
      setState((s) => ({ ...s, isStreaming: false, ...patch }));
      session.abort();
    };

    const apply = (event) => {
      if (event.type === 'done') return finish({ streamedText: event.text, isDone: true });
      if (event.type === 'error') return finish({ error: event.message || 'Summary failed' });
      if (event.run < run) return; // late output from an old attempt
      if (event.run > run || event.type === 'reset') { run = event.run; text = ''; }
      if (event.type === 'chunk') text += event.text;
      setState((s) => ({ ...s, streamedText: text }));
    };

    const readStream = async () => {
      const connection = new AbortController();
      const cancel = () => connection.abort();
      session.signal.addEventListener('abort', cancel);
      let watchdog;
      const arm = () => { clearTimeout(watchdog); watchdog = setTimeout(cancel, 35000); };
      try {
        arm(); // the server pings every 15s, so silence means a dead connection
        const res = await fetch(`${API_URL}/api/summary/${summaryId}/stream`, {
          signal: connection.signal,
          credentials: 'include',
          headers: {
            Authorization: `Bearer ${localStorage.getItem('accessToken')}`,
            ...(lastId ? { 'Last-Event-ID': lastId } : {}),
          },
        });
        if (!res.ok) throw new Error(`Stream ${res.status}`);
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done || session.signal.aborted) return;
          arm();
          buffer += value;
          const blocks = buffer.split('\n\n');
          buffer = blocks.pop(); // keep the incomplete event
          for (const block of blocks) {
            const data = block.match(/^data: (.*)$/m)?.[1];
            if (!data) continue;
            apply(JSON.parse(data));
            lastId = block.match(/^id: (.*)$/m)?.[1] ?? lastId; // only after applying
            failures = 0;
            if (session.signal.aborted) return;
          }
        }
      } finally {
        clearTimeout(watchdog);
        session.signal.removeEventListener('abort', cancel);
      }
    };

    while (!session.signal.aborted) {
      if (Date.now() > deadline) {
        return finish({ error: 'Still processing. Check your dashboard shortly.' });
      }
      try {
        // Also refreshes an expired access token through the axios interceptor.
        const { data } = await api.get(`/summary/${summaryId}`, { timeout: 10000 });
        if (data.status === 'DONE') return finish({ streamedText: data.summaryText, isDone: true });
        if (data.status === 'FAILED') return finish({ error: data.errorMsg || 'Summary failed' });
        await readStream();
      } catch (e) {
        if (e.response?.status === 404) return finish({ error: 'Summary not found' });
      }
      const delay = Math.min(15000, 1000 * 2 ** failures++);
      if (!session.signal.aborted) await sleep(delay / 2 + Math.random() * (delay / 2));
    }
  }, []);

  return { ...state, startStream, stopStream, reset };
};
