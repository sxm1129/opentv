import { createContext, useContext, useEffect, useRef, useState, type ComponentProps, type MouseEventHandler } from 'react';

export const ThumbnailFallback = createContext(false);

const playPlaceholder = 'data:image/svg+xml,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 90"><path fill="gray" d="M70 30v30l25-15z"/></svg>',
);

type Props = Omit<ComponentProps<'img'>, 'src' | 'onClick' | 'onLoadedMetadata'> & {
  src: string;
  kind?: 'image' | 'video';
  onClick?: MouseEventHandler<HTMLElement>;
  onLoadedMetadata?: ComponentProps<'video'>['onLoadedMetadata'];
  hasPlayButton?: boolean;
};

function VideoFrame({ src, alt, className, onClick, onLoadedMetadata, loading }: Props) {
  const ref = useRef<HTMLVideoElement>(null);
  // RecoverableMedia starts its timeout at mount. Even an offscreen eager
  // thumbnail must deliver its first loadedmetadata before we can detach it.
  const [awaitingMetadata, setAwaitingMetadata] = useState(loading === 'eager');
  const [visible, setVisible] = useState(loading === 'eager');
  const attached = visible || awaitingMetadata;
  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    const observer = new IntersectionObserver(entries => {
      setVisible(entries[entries.length - 1].isIntersecting);
    });
    observer.observe(video);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    // Removing src alone leaves the previous resource selected in Chromium.
    if (!attached && ref.current?.currentSrc) ref.current.load();
  }, [attached]);

  return (
    <video ref={ref} src={attached ? src : undefined} muted playsInline preload="metadata"
      className={className} aria-label={alt || undefined} draggable={false}
      onClick={onClick} onLoadedMetadata={event => {
        setAwaitingMetadata(false);
        onLoadedMetadata?.(event);
      }} />
  );
}

export function MediaThumbnail({ src, kind = 'image', alt = '', onLoadedMetadata, hasPlayButton, ...props }: Props) {
  const [failed, setFailed] = useState('');
  const fallback = useContext(ThumbnailFallback) || failed === src;
  // Preserve the hosted/standalone prefix, owner, encoded path and retry query.
  const local = /^\/(?:[^/?#]+\/)*projects\/[^/?#]+\/assets\/file\?/.test(src);
  if (kind === 'video' && /^(?:https:\/\/|blob:)/i.test(src)) {
    return <VideoFrame key={src} src={src} alt={alt} className={props.className} loading={props.loading}
      onClick={props.onClick} onLoadedMetadata={onLoadedMetadata} />;
  }
  const thumbnail = local && !fallback && !/\.svg(?:&|$)/i.test(src)
    && !/[?&]path=assets(?:%2f|\/)thumbnails(?:%2f|\/)/i.test(src);
  const url = thumbnail ? src.replace('/assets/file?', '/assets/thumb?')
    : kind === 'video' ? playPlaceholder : src;
  return (
    <img {...props} src={url} alt={alt} draggable={false} loading="lazy" decoding="async"
      style={url === playPlaceholder && hasPlayButton ? { ...props.style, opacity: 0 } : props.style}
      data-thumbnail={thumbnail ? kind : undefined}
      data-poster-failed={fallback && kind === 'video' || undefined}
      onError={thumbnail ? () => setFailed(src) : props.onError}
    />
  );
}
