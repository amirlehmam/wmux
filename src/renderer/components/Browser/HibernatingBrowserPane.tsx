import { useEffect, useState } from 'react';
import BrowserPane, { type BrowserPaneProps } from './BrowserPane';
import { useKeepRendering } from '../../utils/browser-keep-rendering';
import { hibernationDelayMs } from '../../utils/browser-hibernation';

/**
 * A BrowserPane that unmounts its webview after the surface has been hidden
 * for `hibernateAfterMinutes`, and mounts it again the moment the surface is
 * shown. See utils/browser-hibernation.ts for what that costs and when it
 * never happens. 0 keeps the pane mounted for good, as it always was.
 */
export default function HibernatingBrowserPane({
  hibernateAfterMinutes,
  ...props
}: BrowserPaneProps & { hibernateAfterMinutes: number }) {
  const keepRendering = useKeepRendering(props.surfaceId);
  const delay = hibernationDelayMs({
    minutes: hibernateAfterMinutes,
    visible: props.visible ?? true,
    engine: props.engine ?? 'web',
    keepRendering,
  });
  const [asleep, setAsleep] = useState(false);

  useEffect(() => {
    if (delay === null) {
      setAsleep(false);
      return;
    }
    const timer = setTimeout(() => setAsleep(true), delay);
    return () => clearTimeout(timer);
  }, [delay]);

  // `delay !== null` as well as `asleep`: a surface shown again wakes in the
  // same render, not one effect later, so it never paints the placeholder.
  if (asleep && delay !== null) {
    return <div className="browser-pane browser-pane--hibernated" data-hibernated="true" />;
  }
  return <BrowserPane {...props} />;
}
