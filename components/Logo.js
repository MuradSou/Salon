// Replace /public/logo.svg with the salon's own logo (same file name), or a logo.png and change src.
export default function Logo({ size = 88 }) {
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src="/logo.svg"
      alt="Logo"
      width={size}
      height={size}
      className="rounded-full ring-1 ring-gold-400/40 shadow-[0_0_40px_rgba(232,195,122,0.25)]"
    />
  );
}
