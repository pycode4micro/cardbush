import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ChatMessage, ChatToolExecution } from '../../types';
import { fetchRuntimeTurnToolExecutionDetails } from '../../backend/api';
import { ImageGalleryContext } from './ImageGalleryContext';
import { ConversationHostContext } from '../conversationHost';
import { appendGalleryImages, galleryImage, galleryImageKey, imageDirectory, sessionGalleryImages,
  type ImageGallerySource, type ImagePreviewSource } from './imageGallery';
const emptyMessages: ChatMessage[] = [];
const readEmpty = () => emptyMessages;
const subscribeEmpty = () => () => {};

export function useImageGallery(initial: ImagePreviewSource, source: ImageGallerySource | undefined, onClose: () => void) {
  const context = useContext(ImageGalleryContext);
  const host = useContext(ConversationHostContext);
  const isToolGallery = source?.kind === 'tool';
  const transcript = !source || isToolGallery ? context : null;
  const messages = useSyncExternalStore(transcript?.subscribe ?? subscribeEmpty, transcript?.read ?? readEmpty, readEmpty);
  const sessionId = context?.sessionId;
  const openedSession = useRef(sessionId);
  const directory = source?.kind === 'directory' && !host ? imageDirectory(initial) : '';
  const suppliedImages = source?.kind === 'directory' ? undefined : source?.images;
  const [details, setDetails] = useState<{ sessionId: string | undefined; turns: Map<string, ChatToolExecution[]> }>();
  const detailTurns = details?.sessionId === sessionId ? details?.turns : undefined;
  const toolDetails = host?.toolDetails ?? ((sessionId: string, turnId: string) => fetchRuntimeTurnToolExecutionDetails({ sessionId, turnId }));
  const deferred = useMemo(() => {
    if (!isToolGallery) return '';
    const turns = new Set<string>();
    const visit = (message: ChatMessage) => {
      message.loopHistory?.forEach(visit);
      if (!message.conversationId) return;
      for (const execution of message.toolExecutions ?? []) {
        const turnId = execution.turnId ?? message.turnId;
        if (turnId && execution.metadata.nativeResultDeferred === true && ['inject_image_input', 'view_image'].includes(execution.name)) {
          turns.add(JSON.stringify([message.conversationId, turnId]));
        }
      }
    };
    messages.forEach(visit);
    return [...turns].join('\n');
  }, [messages, isToolGallery]);
  const readDetails = useRef(toolDetails);
  readDetails.current = toolDetails;
  useEffect(() => {
    if (!deferred) return;
    let active = true;
    const read = async () => {
      const turns = new Map(detailTurns);
      for (const key of deferred.split('\n')) {
        if (!active) return;
        if (turns.has(key)) continue;
        const [conversationId, turnId] = JSON.parse(key) as [string, string];
        try { turns.set(key, await readDetails.current(conversationId, turnId)); }
        catch { /* Images already loaded in the transcript remain available. */ }
      }
      if (active) setDetails({ sessionId, turns });
    };
    void read();
    return () => { active = false; };
  }, [deferred, sessionId]);

  const knownImages = useMemo(() => {
    const sessionImages = transcript ? sessionGalleryImages(messages, transcript.workspaceRoot, transcript.pathAliases,
      (execution, message) => detailTurns?.get(JSON.stringify([message.conversationId, execution.turnId ?? message.turnId]))
        ?.find(record => record.id === execution.id)) : [];
    const initialKey = galleryImageKey(initial);
    return appendGalleryImages(sessionImages, [...(suppliedImages ?? []), initial])
      .map(image => galleryImageKey(image) === initialKey ? initial : image);
  }, [suppliedImages, transcript, messages, initial, detailTurns]);
  const [images, setImages] = useState(knownImages);
  const [selected, setSelected] = useState(() => galleryImageKey(initial));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [skipped, setSkipped] = useState(0);
  const [more, setMore] = useState(false);
  const continueScanRef = useRef<(() => void) | null>(null);
  const index = Math.max(0, images.findIndex(image => galleryImageKey(image) === selected));
  const image = images[index] ?? initial;

  const initialIdentity = `${galleryImageKey(initial)}\n${initial.src}`;
  const lastInitial = useRef(initialIdentity);
  useLayoutEffect(() => {
    if (lastInitial.current === initialIdentity) return;
    lastInitial.current = initialIdentity;
    setImages(knownImages);
    setSelected(galleryImageKey(initial));
  }, [initialIdentity, knownImages, initial]);

  useEffect(() => {
    if (sessionId !== openedSession.current) onClose();
  }, [sessionId, onClose]);

  useEffect(() => {
    if (transcript || suppliedImages) {
      setImages(current => isToolGallery ? appendGalleryImages(knownImages, current) : appendGalleryImages(current, knownImages));
    }
  }, [transcript, suppliedImages, knownImages, isToolGallery]);

  useEffect(() => {
    const bridge = window.cardbushDesktop;
    if (!directory || !bridge?.startImageGallery) return;
    let cancelled = false;
    let running = false;
    let id = '';
    setSkipped(0);
    const scan = async () => {
      if (running || cancelled) return;
      running = true;
      setLoading(true); setError(''); setMore(false);
      try {
        let page = id ? await bridge.nextImageGallery(id) : await bridge.startImageGallery(directory, false);
        id = page.id;
        let count = 0;
        while (!cancelled) {
          setImages(current => appendGalleryImages(current, page.images.map(entry => galleryImage(entry.path, entry.name))));
          setSkipped(page.skipped);
          count += page.images.length;
          if (page.done) { id = ''; break; }
          // An unusually large gallery is expanded explicitly, without retaining image bytes.
          if (count >= 2048) { setMore(true); break; }
          await new Promise(resolve => setTimeout(resolve, 16));
          if (cancelled) break;
          page = await bridge.nextImageGallery(id);
        }
      } catch (cause) {
        id = '';
        if (!cancelled) setError(String(cause instanceof Error ? cause.message : cause));
      } finally {
        running = false;
        if (cancelled && id) void bridge.closeImageGallery(id).catch(() => undefined);
        if (!cancelled) setLoading(false);
      }
    };
    continueScanRef.current = () => { void scan(); };
    void scan();
    return () => {
      cancelled = true;
      continueScanRef.current = null;
      if (id) void bridge.closeImageGallery(id).catch(() => undefined);
    };
  }, [directory]);

  const move = useCallback((delta: number) => {
    setSelected(current => {
      const position = Math.max(0, images.findIndex(entry => galleryImageKey(entry) === current));
      return galleryImageKey(images[Math.max(0, Math.min(images.length - 1, position + delta))] ?? initial);
    });
  }, [images, initial]);
  return { image, images, index, move, loading, error, skipped, more, continueScan: () => continueScanRef.current?.() };
}
