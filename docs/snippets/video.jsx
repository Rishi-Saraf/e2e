/**
 * A muted, looping clip in a hairline frame with its caption underneath. It
 * plays on its own unless the reader prefers reduced motion; the controls
 * are always there.
 *
 * The page writes the `<video>` element itself, followed by the caption.
 * The docs site renders its own copy of this component and drops the page's
 * import of it.
 */
export const Video = ({ children }) => {
  const figure = useRef(null);

  useEffect(() => {
    if (window.matchMedia('(prefers-reduced-motion: no-preference)').matches) {
      figure.current?.querySelector('video')?.play().catch(() => {});
    }
  }, []);

  return (
    <div ref={figure} className="video-figure">
      {children}
    </div>
  );
};
