import React from "react";
import {
  ChevronLeft,
  ChevronRight,
  Download,
  Paperclip,
  RefreshCw,
  Search,
  Star,
} from "lucide-react";
import type { MessageSummary } from "../shared/types";
import { formatEmailDate } from "../lib/sanitize";

interface MessageListProps {
  folderName: string;
  messages: MessageSummary[];
  selectedUid: number | null;
  loading: boolean;
  error: string | null;
  searchQuery: string;
  unreadOnly: boolean;
  page: number;
  pageSize: number;
  total: number;
  hasMore: boolean;
  exporting?: boolean;
  onSearchChange: (q: string) => void;
  onSearchSubmit: () => void;
  onToggleUnreadOnly: () => void;
  onRefresh: () => void;
  onExportMbox?: () => void;
  onSelectMessage: (msg: MessageSummary) => void;
  onToggleStar: (msg: MessageSummary) => void;
  onPageChange: (nextPage: number) => void;
}

export function MessageList({
  folderName,
  messages,
  selectedUid,
  loading,
  error,
  searchQuery,
  unreadOnly,
  page,
  pageSize,
  total,
  hasMore,
  exporting,
  onSearchChange,
  onSearchSubmit,
  onToggleUnreadOnly,
  onRefresh,
  onExportMbox,
  onSelectMessage,
  onToggleStar,
  onPageChange,
}: MessageListProps) {
  const startItem = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const endItem = Math.min(total, page * pageSize);

  return (
    <div className="flex flex-col h-full bg-white border-r border-slate-200 w-full md:w-[360px] xl:w-[400px] shrink-0">
      {/* Toolbar */}
      <div className="px-4 py-3 border-b border-slate-200 space-y-2.5 shrink-0">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-baseline gap-2 min-w-0">
            <h2 className="font-display text-base font-semibold text-slate-900 truncate">
              {folderName}
            </h2>
            {total > 0 && (
              <span className="text-xs font-mono tabular-nums text-slate-400">
                {total}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={onToggleUnreadOnly}
              className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                unreadOnly
                  ? "bg-blue-50 text-blue-700"
                  : "text-slate-600 hover:bg-slate-100"
              }`}
            >
              Unread
            </button>
            <button
              type="button"
              onClick={onRefresh}
              disabled={loading}
              title="Refresh folder"
              aria-label="Refresh folder"
              className="p-1.5 rounded-md text-slate-500 hover:text-slate-900 hover:bg-slate-100 disabled:opacity-50"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? "animate-spin" : ""}`} />
            </button>
            {onExportMbox && (
              <button
                type="button"
                onClick={onExportMbox}
                disabled={exporting || total === 0}
                title="Export emails as .mbox"
                aria-label="Export emails as .mbox"
                className="px-2 py-1 text-xs font-medium rounded-md text-slate-600 hover:text-slate-900 hover:bg-slate-100 disabled:opacity-40 inline-flex items-center gap-1 whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5" />
                {exporting ? "Exporting..." : ".mbox"}
              </button>
            )}
          </div>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            onSearchSubmit();
          }}
          className="relative"
        >
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder="Search sender, subject, or text"
            className="w-full pl-9 pr-3 py-1.5 text-sm bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:bg-white focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
          />
        </form>
      </div>

      {/* Rows */}
      <div className="flex-1 overflow-y-auto divide-y divide-slate-100">
        {loading && messages.length === 0 ? (
          <div className="p-4 space-y-4">
            {[1, 2, 3, 4, 5].map((i) => (
              <div key={i} className="space-y-2 animate-pulse">
                <div className="flex justify-between">
                  <div className="h-3.5 w-32 bg-slate-200 rounded" />
                  <div className="h-3 w-12 bg-slate-100 rounded" />
                </div>
                <div className="h-3.5 w-3/4 bg-slate-200 rounded" />
                <div className="h-3 w-1/2 bg-slate-100 rounded" />
              </div>
            ))}
          </div>
        ) : error ? (
          <div className="p-6 text-center">
            <p className="text-sm font-medium text-slate-900">
              Unable to load messages
            </p>
            <p className="text-xs text-red-600 mt-1">{error}</p>
            <button
              type="button"
              onClick={onRefresh}
              className="mt-4 px-3.5 py-1.5 text-xs font-medium bg-slate-900 text-white rounded-md hover:bg-slate-800"
            >
              Try again
            </button>
          </div>
        ) : messages.length === 0 ? (
          <div className="p-10 text-center">
            <p className="text-sm font-medium text-slate-700">
              No messages in {folderName}
            </p>
            <p className="text-xs text-slate-500 mt-1">
              {searchQuery
                ? "No emails matched your search query."
                : "New mail from your server will appear here."}
            </p>
          </div>
        ) : (
          messages.map((msg) => {
            const sender =
              msg.from[0]?.name || msg.from[0]?.address || "Unknown sender";
            const isSelected = selectedUid === msg.uid;
            return (
              <div
                key={msg.uid}
                role="button"
                tabIndex={0}
                onClick={() => onSelectMessage(msg)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onSelectMessage(msg);
                  }
                }}
                className={`px-4 py-3 cursor-pointer transition-colors ${
                  isSelected
                    ? "bg-blue-50/75"
                    : msg.seen
                      ? "bg-white hover:bg-slate-50"
                      : "bg-slate-50/70 hover:bg-slate-100/80"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span
                    className={`text-sm truncate ${
                      msg.seen
                        ? "font-normal text-slate-700"
                        : "font-semibold text-slate-950"
                    }`}
                  >
                    {sender}
                  </span>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {msg.hasAttachments && (
                      <Paperclip className="w-3.5 h-3.5 text-slate-400" />
                    )}
                    <span className="text-xs font-mono tabular-nums text-slate-500">
                      {formatEmailDate(msg.date)}
                    </span>
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2 mt-1">
                  <p
                    className={`text-xs truncate ${
                      msg.seen
                        ? "font-normal text-slate-600"
                        : "font-semibold text-slate-900"
                    }`}
                  >
                    {msg.subject}
                  </p>
                  <button
                    type="button"
                    aria-label={msg.flagged ? "Unstar message" : "Star message"}
                    onClick={(e) => {
                      e.stopPropagation();
                      onToggleStar(msg);
                    }}
                    className={`p-0.5 rounded shrink-0 ${
                      msg.flagged
                        ? "text-amber-500"
                        : "text-slate-300 hover:text-slate-500"
                    }`}
                  >
                    <Star
                      className="w-3.5 h-3.5"
                      fill={msg.flagged ? "currentColor" : "none"}
                    />
                  </button>
                </div>

                {msg.preview && (
                  <p className="text-xs text-slate-400 truncate mt-0.5">
                    {msg.preview}
                  </p>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Pagination Footer */}
      {total > 0 && (
        <div className="px-4 py-2 border-t border-slate-200 flex items-center justify-between text-xs text-slate-500 shrink-0">
          <span className="font-mono tabular-nums">
            {startItem}–{endItem} of {total}
          </span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={page <= 1 || loading}
              onClick={() => onPageChange(page - 1)}
              aria-label="Previous page"
              className="p-1 rounded hover:bg-slate-100 disabled:opacity-40"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <button
              type="button"
              disabled={!hasMore || loading}
              onClick={() => onPageChange(page + 1)}
              aria-label="Next page"
              className="p-1 rounded hover:bg-slate-100 disabled:opacity-40"
            >
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
