/** Shared by the standard client and the isolated workspace. */
export function BrandMark({ className = "brand-mark" }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 36 36" fill="none" stroke="currentColor" strokeWidth="3" aria-hidden="true">
      <path d="M3 13V3h10m10 0h10v10m0 10v10H23m-10 0H3V23" />
      <path d="M11 11h14v14H11z" fill="currentColor" />
    </svg>
  );
}
