import { useEffect, useState } from 'react';
import { CaseDialog } from '../cases/CaseDialog';
import { inspector as copy } from '../i18n/zh-CN/inspector';
import { getImageUrl } from '../api/client';
import { useWorkbenchStore } from '../store/workbenchStore';

export function EvidenceImage({ caseId, imageId, alt, className, expandable = false }: {
  caseId: string;
  imageId: string;
  alt: string;
  className: string;
  expandable?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const moving = useWorkbenchStore(s => s.isScrubbing || s.isPlaying);
  const src = getImageUrl(caseId, imageId);
  const [settledSrc, setSettledSrc] = useState(() => moving ? null : src);
  useEffect(() => {
    if (!moving) setSettledSrc(src);
  }, [moving, src]);

  // Keep an already visible image mounted without initiating a new GET during F3 playback or scrubbing.
  if (settledSrc !== src) return null;
  const image = <img src={src} alt={alt} className={className} />;
  return expandable ? <>
    <button type="button" className="block max-w-full cursor-zoom-in" aria-label={`${copy.enlargeImage} · ${alt}`} disabled={moving} onClick={() => setExpanded(true)}>{image}</button>
    {expanded && <CaseDialog title={alt} onClose={() => setExpanded(false)}>
      <img src={src} alt={alt} className="max-h-[70vh] w-full object-contain" />
    </CaseDialog>}
  </> : image;
}
