import { useEffect, useState } from "react";
import { resolveApiUrl } from "../lib/api";

interface AvatarProps {
  name: string;
  email?: string;
  avatarUrl?: string | null;
  size?: "xs" | "sm" | "md" | "lg";
  className?: string;
}

const SIZE_CLASSES: Record<NonNullable<AvatarProps["size"]>, string> = {
  xs: "w-6 h-6 text-[10px]",
  sm: "w-8 h-8 text-xs",
  md: "w-10 h-10 text-sm",
  lg: "w-12 h-12 text-base",
};

const PALETTE = [
  "bg-slate-800 text-white",
  "bg-blue-700 text-white",
  "bg-indigo-700 text-white",
  "bg-teal-700 text-white",
  "bg-emerald-700 text-white",
  "bg-sky-700 text-white",
  "bg-slate-600 text-white",
];

function getInitials(name: string, email?: string): string {
  const source = (name || email || "?").trim();
  if (!source) return "?";
  const parts = source
    .replace(/<[^>]*>/g, "")
    .split(/[\s._@-]+/)
    .filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  return source.slice(0, 2).toUpperCase();
}

function getToneClass(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return PALETTE[hash % PALETTE.length];
}

export function Avatar({
  name,
  email,
  avatarUrl,
  size = "sm",
  className = "",
}: AvatarProps) {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [avatarUrl]);

  const sizeClass = SIZE_CLASSES[size];
  const resolved = avatarUrl ? resolveApiUrl(avatarUrl) : null;

  if (resolved && !failed) {
    return (
      <img
        src={resolved}
        alt={name || email || "Profile picture"}
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
        className={`${sizeClass} rounded-full object-cover border border-slate-200 bg-slate-100 shrink-0 ${className}`}
      />
    );
  }

  const tone = getToneClass((email || name || "mail").toLowerCase());
  const initials = getInitials(name, email);

  return (
    <span
      aria-hidden="true"
      className={`${sizeClass} ${tone} rounded-full inline-flex items-center justify-center font-display font-semibold tracking-tight shrink-0 select-none ${className}`}
    >
      {initials}
    </span>
  );
}
