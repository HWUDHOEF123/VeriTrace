import { useLayoutEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { Dialog } from '../components/ui';
import { introText } from '../i18n/zh-CN/intro';
import './intro.css';

function IntroPlayer() {
  const video = useRef<HTMLVideoElement>(null);
  const [failed, setFailed] = useState(false);

  useLayoutEffect(() => {
    const player = video.current;
    if (!player) return;
    player.src = '/media/veritrace-lk99-v1.mp4';
    void player.play().catch(error => {
      if (error.name !== 'NotAllowedError' && error.name !== 'AbortError' && video.current === player) {
        setFailed(true);
      }
    });
    return () => {
      player.pause();
      player.removeAttribute('src');
      player.load();
    };
  }, [failed]);

  if (failed) return (
    <div className="vt-intro-error">
      <p role="alert">{introText.failed}</p>
      <button type="button" onClick={() => setFailed(false)}>{introText.retry}</button>
    </div>
  );
  return <video ref={video} controls controlsList="nodownload" playsInline aria-label={introText.caseTitle}
    onError={() => setFailed(true)} />;
}

export function IntroVideoDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Dialog className="vt-intro-dialog" title={introText.playerTitle}
      open={open} onClose={onClose} onBackdropClick={onClose}>
      <span className="vt-intro-detail">{introText.playerDetail}</span>
      <button type="button" onClick={onClose}>
        {introText.close}<X size={16} aria-hidden="true" />
      </button>
      {open && <IntroPlayer />}
    </Dialog>
  );
}
