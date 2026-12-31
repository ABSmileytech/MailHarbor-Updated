import React, { useMemo, useState } from "react";
import {
  Archive,
  ArrowLeft,
  Download,
  FolderInput,
  Forward,
  MailOpen,
  Paperclip,
  Reply,
  ReplyAll,
  Star,
  Trash2,
} from "lucide-react";
import type { MessageDetail, PublicFolder } from "../shared/types";
import {
  formatAddress,
  formatBytes,
  formatFullDate,
  sanitizeEmailHtml,
} from "../lib/sanitize";
import { buildAttachmentUrl } from "../lib/api";

interface ReadingPaneProps {
  accountId: string;
  folderPath: string;
  folders: PublicFolder[];
  message: MessageDetail | null;
  loading: boolean;
  onBackMobile: () => void;
  onReply: (mode: "reply" | "reply_all" | "forward", msg: MessageDetail) => void;
  onFlagAction: (action: "read" | "unread" | "star" | "unstar") => void;
  onMove: (toFolder: string) => void;
  onArchive: () => void;
  onDelete: () => void;
}

export function ReadingPane({
  accountId,
  folderPath,
  folders,
  message,
  loading,
  onBackMobile,
  onReply,
  onFlagAction,
  onMove,
  onArchive,
  onDelete,
}: ReadingPaneProps) {
  const [viewMode, setViewMode] = useState<"html" | "text">("html");
  const [moveOpen, setMoveOpen] = useState(false);

  const sanitizedSrcDoc = useMemo(() => {
    if (!message?.html) return null;
    return sanitizeEmailHtml(message.html);
  }, [message?.html]);

  const hasArchiveFolder = folders.some((f) => f.role === "archive");

  if (loading) {
    return (
      <div className="flex-1 bg-white p-8 space-y-5 overflow-y-auto">
        <div className="h-6 w-2/3 bg-slate-200 rounded animate-pulse" />
        <div className="h-4 w-1/3 bg-slate-100 rounded animate-pulse" />
        <div className="border-t border-slate-100 pt-6 space-y-3">
          <div className="h-4 w-full bg-slate-100 rounded animate-pulse" />
          <div className="h-4 w-11/12 bg-slate-100 rounded animate-pulse" />
          <div className="h-4 w-3/4 bg-slate-100 rounded animate-pulse" />
        </div>
      </div>
    );
  }

  if (!message) {
    return (
      <div className="hidden md:flex flex-1 bg-slate-50/60 items-center justify-center p-10 text-center">
        <div>
          <p className="font-display text-base font-medium text-slate-700">
            Select a message to read
          </p>
          <p className="text-xs text-slate-500 mt-1">
            Messages are loaded directly from your connected mail server.
          </p>
        </div>
      </div>
    );
  }

  const moveTargets = folders.filter((f) => f.path !== folderPath);

  return (
    <div className="flex-1 flex flex-col bg-white min-w-0 h-full overflow-hidden">
      {/* Action Toolbar */}
      <div className="px-4 py-2.5 border-b border-slate-200 flex items-center justify-between gap-2 shrink-0 flex-wrap">
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={onBackMobile}
            aria-label="Back to messages"
            className="md:hidden p-1.5 rounded-md text-slate-600 hover:bg-slate-100"
          >
            <ArrowLeft className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => onReply("reply", message)}
            className="px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 rounded-md flex items-center gap-1.5 whitespace-nowrap"
          >
            <Reply className="w-3.5 h-3.5" />
            Reply
          </button>
          <button
            type="button"
            onClick={() => onReply("reply_all", message)}
            className="px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 rounded-md flex items-center gap-1.5 whitespace-nowrap"
          >
            <ReplyAll className="w-3.5 h-3.5" />
            Reply all
          </button>
          <button
            type="button"
            onClick={() => onReply("forward", message)}
            className="px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 rounded-md flex items-center gap-1.5 whitespace-nowrap"
          >
            <Forward className="w-3.5 h-3.5" />
            Forward
          </button>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() =>
              onFlagAction(message.flagged ? "unstar" : "star")
            }
            title={message.flagged ? "Unstar" : "Star"}
            className={`p-1.5 rounded-md hover:bg-slate-100 ${
              message.flagged ? "text-amber-500" : "text-slate-500"
            }`}
          >
            <Star
              className="w-4 h-4"
              fill={message.flagged ? "currentColor" : "none"}
            />
          </button>
          <button
            type="button"
            onClick={() => onFlagAction("unread")}
            title="Mark as unread"
            className="p-1.5 rounded-md text-slate-500 hover:text-slate-900 hover:bg-slate-100"
          >
            <MailOpen className="w-4 h-4" />
          </button>
          {hasArchiveFolder && (
            <button
              type="button"
              onClick={onArchive}
              title="Archive"
              className="p-1.5 rounded-md text-slate-500 hover:text-slate-900 hover:bg-slate-100"
            >
              <Archive className="w-4 h-4" />
            </button>
          )}
          {moveTargets.length > 0 && (
            <div className="relative">
              <button
                type="button"
                onClick={() => setMoveOpen((v) => !v)}
                title="Move to folder"
                className="p-1.5 rounded-md text-slate-500 hover:text-slate-900 hover:bg-slate-100"
              >
                <FolderInput className="w-4 h-4" />
              </button>
              {moveOpen && (
                <div className="absolute right-0 top-full mt-1 z-30 w-48 bg-white border border-slate-200 rounded-lg shadow-lg py-1">
                  {moveTargets.map((f) => (
                    <button
                      key={f.path}
                      type="button"
                      onClick={() => {
                        setMoveOpen(false);
                        onMove(f.path);
                      }}
                      className="w-full px-3 py-1.5 text-left text-xs text-slate-700 hover:bg-slate-100 truncate"
                    >
                      {f.name}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          <button
            type="button"
            onClick={onDelete}
            title="Delete message"
            className="p-1.5 rounded-md text-slate-500 hover:text-red-600 hover:bg-red-50"
          >
            <Trash2 className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Content */}
      <div className="flex-1 overflow-y-auto px-6 py-6">
        <h1 className="font-display text-xl font-semibold text-slate-900 tracking-tight leading-snug">
          {message.subject}
        </h1>

        <div className="mt-4 pb-4 border-b border-slate-200 flex flex-col sm:flex-row sm:items-start justify-between gap-2 text-xs">
          <div className="space-y-1 min-w-0">
            <p className="text-slate-900">
              <span className="font-semibold">From:</span>{" "}
              {message.from.map(formatAddress).join(", ") || "Unknown"}
            </p>
            <p className="text-slate-600">
              <span className="font-medium text-slate-700">To:</span>{" "}
              {message.to.map(formatAddress).join(", ") || "—"}
            </p>
            {message.cc.length > 0 && (
              <p className="text-slate-600">
                <span className="font-medium text-slate-700">CC:</span>{" "}
                {message.cc.map(formatAddress).join(", ")}
              </p>
            )}
          </div>
          <div className="flex items-center gap-3 shrink-0">
            <span className="text-slate-500 font-mono tabular-nums">
              {formatFullDate(message.date)}
            </span>
            {message.html && (
              <button
                type="button"
                onClick={() =>
                  setViewMode((v) => (v === "html" ? "text" : "html"))
                }
                className="text-blue-700 hover:underline whitespace-nowrap"
              >
                {viewMode === "html" ? "Plain text" : "Rich HTML"}
              </button>
            )}
          </div>
        </div>

        {/* Attachments */}
        {message.attachments.length > 0 && (
          <div className="py-3 border-b border-slate-200">
            <p className="text-xs font-medium text-slate-500 mb-2 flex items-center gap-1.5">
              <Paperclip className="w-3.5 h-3.5" />
              {message.attachments.length} attachment
              {message.attachments.length === 1 ? "" : "s"}
            </p>
            <div className="flex flex-wrap gap-2">
              {message.attachments.map((att) => (
                <button
                  key={att.id}
                  type="button"
                  onClick={async () => {
                    const url = buildAttachmentUrl(
                      accountId,
                      message.uid,
                      att.id,
                      folderPath
                    );
                    const { getSessionToken } = await import("../lib/api");
                    const token = getSessionToken();
                    const res = await fetch(url, {
                      credentials: "include",
                      headers: token
                        ? { Authorization: `Bearer ${token}` }
                        : undefined,
                    });
                    if (!res.ok) return;
                    const blob = await res.blob();
                    const objectUrl = URL.createObjectURL(blob);
                    const a = document.createElement("a");
                    a.href = objectUrl;
                    a.download = att.filename;
                    document.body.appendChild(a);
                    a.click();
                    a.remove();
                    URL.revokeObjectURL(objectUrl);
                  }}
                  className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-slate-50 hover:bg-slate-100 border border-slate-200 text-xs text-slate-800 transition-colors"
                >
                  <span className="max-w-[200px] truncate font-medium">
                    {att.filename}
                  </span>
                  <span className="text-slate-400 font-mono tabular-nums">
                    {formatBytes(att.size)}
                  </span>
                  <Download className="w-3.5 h-3.5 text-slate-500" />
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Message Body */}
        <div className="mt-5">
          {viewMode === "html" && sanitizedSrcDoc ? (
            <iframe
              title="Email message body"
              sandbox="allow-popups allow-popups-to-escape-sandbox"
              srcDoc={sanitizedSrcDoc}
              className="w-full min-h-[420px] border-0 bg-white"
              onLoad={(e) => {
                const frame = e.currentTarget;
                try {
                  const h =
                    frame.contentWindow?.document.body.scrollHeight || 420;
                  frame.style.height = `${Math.max(320, h + 24)}px`;
                } catch {
                  // cross-origin sandbox safeguard
                }
              }}
            />
          ) : (
            <pre className="whitespace-pre-wrap font-sans text-sm leading-relaxed text-slate-800">
              {message.text || "(No message body)"}
            </pre>
          )}
        </div>
      </div>
    </div>
  );
}
