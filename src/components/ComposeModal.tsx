import React, { useEffect, useRef, useState } from "react";
import {
  Bold,
  Italic,
  Link2,
  List,
  Paperclip,
  Save,
  Send,
  Trash2,
  Underline,
  X,
} from "lucide-react";
import DOMPurify from "dompurify";
import { apiRequest, ApiError } from "../lib/api";
import { formatBytes, isValidEmail } from "../lib/sanitize";
import type {
  PublicDraft,
  PublicEmailAccount,
  PublicEmailSignature,
  PublicUserPreferences,
} from "../shared/types";

export interface ComposeInitialState {
  draftId?: string;
  composeMode?: "new" | "reply" | "forward";
  fromAccountId: string;
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  bodyHtml: string;
  inReplyTo?: string | null;
  references?: string | null;
}

interface ComposeModalProps {
  mailboxes: PublicEmailAccount[];
  signatures?: PublicEmailSignature[];
  preferences?: PublicUserPreferences | null;
  initial: ComposeInitialState;
  maxAttachmentSizeMb: number;
  onClose: () => void;
  onSent: (accountId: string) => void;
  onDraftSaved: (draft: PublicDraft) => void;
  onDraftDeleted: (draftId: string) => void;
}

export function ComposeModal({
  mailboxes,
  signatures = [],
  preferences = null,
  initial,
  maxAttachmentSizeMb,
  onClose,
  onSent,
  onDraftSaved,
  onDraftDeleted,
}: ComposeModalProps) {
  const [fromAccountId, setFromAccountId] = useState(
    initial.fromAccountId || mailboxes[0]?.id || ""
  );
  const [to, setTo] = useState(initial.to);
  const [cc, setCc] = useState(initial.cc);
  const [bcc, setBcc] = useState(initial.bcc);
  const [showCcBcc, setShowCcBcc] = useState(
    Boolean(initial.cc.trim() || initial.bcc.trim())
  );
  const [subject, setSubject] = useState(initial.subject);
  const [attachments, setAttachments] = useState<File[]>([]);
  const [draftId, setDraftId] = useState<string | undefined>(initial.draftId);
  const [sending, setSending] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const [suggestions, setSuggestions] = useState<
    { id: string; name: string; email: string }[]
  >([]);
  const [activeField, setActiveField] = useState<"to" | "cc" | "bcc" | null>(null);

  const resolveDefaultSignatureId = (accountId: string): string => {
    if (initial.draftId || signatures.length === 0) return "";
    const mode = initial.composeMode || "new";
    if (mode === "new" && preferences?.autoInsertSignatureNew === false) return "";
    if (mode === "reply" && preferences?.autoInsertSignatureReply === false) return "";
    if (mode === "forward" && preferences?.autoInsertSignatureForward === false) return "";

    const byMailbox = signatures.find((s) => s.emailAccountId === accountId);
    if (mode === "reply") {
      return (
        preferences?.replySignatureId ||
        signatures.find((s) => s.isDefaultReply)?.id ||
        byMailbox?.id ||
        signatures.find((s) => s.isDefault)?.id ||
        ""
      );
    }
    if (mode === "forward") {
      return (
        preferences?.forwardSignatureId ||
        signatures.find((s) => s.isDefaultForward)?.id ||
        byMailbox?.id ||
        signatures.find((s) => s.isDefault)?.id ||
        ""
      );
    }
    return (
      preferences?.defaultSignatureId ||
      byMailbox?.id ||
      signatures.find((s) => s.isDefault)?.id ||
      ""
    );
  };

  const [selectedSignatureId, setSelectedSignatureId] = useState(() =>
    resolveDefaultSignatureId(initial.fromAccountId || mailboxes[0]?.id || "")
  );

  const editorRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!editorRef.current) return;
    const baseHtml = initial.bodyHtml || "";
    const sig = signatures.find((s) => s.id === selectedSignatureId);
    const sigBlock =
      sig && !initial.draftId
        ? `<br/><br/><div data-mh-signature="true">${sig.htmlContent}</div>`
        : "";
    editorRef.current.innerHTML = DOMPurify.sanitize(`${sigBlock}${baseHtml}`, {
      FORBID_TAGS: ["script", "iframe", "object", "embed", "form"],
      FORBID_ATTR: ["onerror", "onload", "onclick", "onmouseover", "onfocus", "onblur"],
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initial.bodyHtml]);

  const fetchSuggestions = async (rawValue: string, field: "to" | "cc" | "bcc") => {
    const token = rawValue.split(/[,;]+/).pop()?.trim() || "";
    setActiveField(field);
    if (!token) {
      setSuggestions([]);
      return;
    }
    try {
      const res = await apiRequest<{
        suggestions: { id: string; name: string; email: string }[];
      }>(`/api/contacts/suggestions?q=${encodeURIComponent(token)}`);
      setSuggestions(res.suggestions);
    } catch {
      setSuggestions([]);
    }
  };

  const applySuggestion = (email: string) => {
    const updateField = (current: string) => {
      const parts = current.split(/[,;]+/);
      parts[parts.length - 1] = ` ${email}`;
      return parts.map((p) => p.trim()).filter(Boolean).join(", ") + ", ";
    };
    if (activeField === "to") setTo(updateField);
    if (activeField === "cc") setCc(updateField);
    if (activeField === "bcc") setBcc(updateField);
    setSuggestions([]);
    setActiveField(null);
  };

  const handleSignatureChange = (nextSigId: string) => {
    setSelectedSignatureId(nextSigId);
    if (!editorRef.current) return;
    const existing = editorRef.current.querySelector('[data-mh-signature="true"]');
    if (existing) existing.remove();
    const sig = signatures.find((s) => s.id === nextSigId);
    if (sig) {
      const div = document.createElement("div");
      div.setAttribute("data-mh-signature", "true");
      div.innerHTML = DOMPurify.sanitize(sig.htmlContent, {
        FORBID_TAGS: ["script", "iframe", "object", "embed", "form"],
        FORBID_ATTR: ["onerror", "onload", "onclick", "onmouseover", "onfocus", "onblur"],
      });
      editorRef.current.appendChild(document.createElement("br"));
      editorRef.current.appendChild(div);
    }
  };

  const splitEmails = (val: string) =>
    val
      .split(/[,;]+/)
      .map((s) => s.trim())
      .filter(Boolean);

  const applyFormat = (cmd: string, value?: string) => {
    editorRef.current?.focus();
    document.execCommand(cmd, false, value);
  };

  const handleAddLink = () => {
    const url = window.prompt("Enter link URL (https://...)");
    if (url && /^https?:\/\//i.test(url.trim())) {
      applyFormat("createLink", url.trim());
    }
  };

  const handleFilesSelected = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    const maxBytes = maxAttachmentSizeMb * 1024 * 1024;
    const oversized = files.find((f) => f.size > maxBytes);
    if (oversized) {
      setError(
        `"${oversized.name}" exceeds the ${maxAttachmentSizeMb} MB per-attachment limit.`
      );
      e.target.value = "";
      return;
    }
    setError(null);
    setAttachments((prev) => [...prev, ...files]);
    e.target.value = "";
  };

  const handleSaveDraft = async () => {
    setError(null);
    setStatusMsg(null);
    setSavingDraft(true);
    try {
      const html = editorRef.current?.innerHTML || "";
      const text = editorRef.current?.innerText || "";
      const res = await apiRequest<{ draft: PublicDraft }>("/api/drafts", {
        method: "POST",
        body: JSON.stringify({
          id: draftId,
          emailAccountId: fromAccountId,
          toAddresses: splitEmails(to),
          ccAddresses: splitEmails(cc),
          bccAddresses: splitEmails(bcc),
          subject,
          bodyHtml: html,
          bodyText: text,
          inReplyTo: initial.inReplyTo ?? null,
          referencesHeader: initial.references ?? null,
          attachmentNames: attachments.map((f) => f.name),
        }),
      });
      setDraftId(res.draft.id);
      setStatusMsg("Draft saved.");
      onDraftSaved(res.draft);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save draft.");
    } finally {
      setSavingDraft(false);
    }
  };

  const handleDiscard = async () => {
    if (draftId) {
      try {
        await apiRequest(`/api/drafts/${draftId}`, { method: "DELETE" });
        onDraftDeleted(draftId);
      } catch {
        // close cleanly regardless
      }
    }
    onClose();
  };

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setStatusMsg(null);

    const toList = splitEmails(to);
    const ccList = splitEmails(cc);
    const bccList = splitEmails(bcc);

    if (!fromAccountId) {
      setError("Select a connected sending account.");
      return;
    }
    if (toList.length === 0) {
      setError("Enter at least one recipient email address in the To field.");
      return;
    }
    const invalid = [...toList, ...ccList, ...bccList].find(
      (addr) => !isValidEmail(addr)
    );
    if (invalid) {
      setError(`Invalid email address: "${invalid}".`);
      return;
    }

    setSending(true);
    try {
      const formData = new FormData();
      formData.append("to", JSON.stringify(toList));
      formData.append("cc", JSON.stringify(ccList));
      formData.append("bcc", JSON.stringify(bccList));
      formData.append("subject", subject);
      formData.append("html", editorRef.current?.innerHTML || "");
      formData.append("text", editorRef.current?.innerText || "");
      if (initial.inReplyTo) formData.append("inReplyTo", initial.inReplyTo);
      if (initial.references) formData.append("references", initial.references);
      if (draftId) formData.append("draftId", draftId);
      for (const file of attachments) {
        formData.append("attachments", file);
      }

      await apiRequest(`/api/messages/${encodeURIComponent(fromAccountId)}/send`, {
        method: "POST",
        body: formData,
      });

      if (draftId) onDraftDeleted(draftId);
      onSent(fromAccountId);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to send email.");
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4">
      <div className="w-full max-w-3xl max-h-[90vh] bg-white rounded-xl border border-slate-200 shadow-2xl flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-5 py-3.5 bg-slate-900 text-white flex items-center justify-between shrink-0">
          <h2 className="font-display text-sm font-semibold">New message</h2>
          <button
            type="button"
            onClick={() => setConfirmDiscard(true)}
            aria-label="Close composer"
            className="p-1 rounded hover:bg-slate-800 text-slate-300"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSend} className="flex-1 flex flex-col min-h-0">
          <div className="divide-y divide-slate-200 shrink-0">
            {/* From */}
            <div className="px-5 py-2.5 flex items-center gap-3 text-sm">
              <label
                htmlFor="compose-from"
                className="w-14 text-xs font-medium text-slate-500 shrink-0"
              >
                From
              </label>
              <select
                id="compose-from"
                value={fromAccountId}
                onChange={(e) => setFromAccountId(e.target.value)}
                className="flex-1 text-sm text-slate-900 bg-transparent focus:outline-none"
              >
                {mailboxes.map((mb) => (
                  <option key={mb.id} value={mb.id}>
                    {mb.displayName} &lt;{mb.emailAddress}&gt;
                  </option>
                ))}
              </select>
            </div>

            {/* To */}
            <div className="px-5 py-2.5 flex items-center gap-3 text-sm relative">
              <label
                htmlFor="compose-to"
                className="w-14 text-xs font-medium text-slate-500 shrink-0"
              >
                To
              </label>
              <input
                id="compose-to"
                type="text"
                value={to}
                onChange={(e) => {
                  setTo(e.target.value);
                  void fetchSuggestions(e.target.value, "to");
                }}
                onBlur={() => setTimeout(() => setSuggestions([]), 150)}
                placeholder="recipient@company.com, team@company.com"
                className="flex-1 text-sm text-slate-900 focus:outline-none"
              />
              {!showCcBcc && (
                <button
                  type="button"
                  onClick={() => setShowCcBcc(true)}
                  className="text-xs font-medium text-slate-500 hover:text-slate-900 whitespace-nowrap"
                >
                  CC / BCC
                </button>
              )}
              {activeField === "to" && suggestions.length > 0 && (
                <div className="absolute left-20 right-5 top-full z-30 bg-white border border-slate-200 rounded-lg shadow-lg py-1 max-h-48 overflow-y-auto">
                  {suggestions.map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      onMouseDown={(e) => {
                        e.preventDefault();
                        applySuggestion(s.email);
                      }}
                      className="w-full px-3 py-1.5 text-left hover:bg-blue-50 text-xs flex items-center justify-between gap-2"
                    >
                      <span className="font-medium text-slate-900 truncate">{s.name}</span>
                      <span className="text-slate-500 font-mono truncate">{s.email}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            {showCcBcc && (
              <>
                <div className="px-5 py-2.5 flex items-center gap-3 text-sm">
                  <label
                    htmlFor="compose-cc"
                    className="w-14 text-xs font-medium text-slate-500 shrink-0"
                  >
                    CC
                  </label>
                  <input
                    id="compose-cc"
                    type="text"
                    value={cc}
                    onChange={(e) => setCc(e.target.value)}
                    placeholder="Comma-separated addresses"
                    className="flex-1 text-sm text-slate-900 focus:outline-none"
                  />
                </div>
                <div className="px-5 py-2.5 flex items-center gap-3 text-sm">
                  <label
                    htmlFor="compose-bcc"
                    className="w-14 text-xs font-medium text-slate-500 shrink-0"
                  >
                    BCC
                  </label>
                  <input
                    id="compose-bcc"
                    type="text"
                    value={bcc}
                    onChange={(e) => setBcc(e.target.value)}
                    placeholder="Comma-separated addresses"
                    className="flex-1 text-sm text-slate-900 focus:outline-none"
                  />
                </div>
              </>
            )}

            {/* Subject */}
            <div className="px-5 py-2.5 flex items-center gap-3 text-sm">
              <label
                htmlFor="compose-subject"
                className="w-14 text-xs font-medium text-slate-500 shrink-0"
              >
                Subject
              </label>
              <input
                id="compose-subject"
                type="text"
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
                placeholder="Email subject"
                className="flex-1 text-sm text-slate-900 focus:outline-none"
              />
            </div>
          </div>

          {/* Formatting bar */}
          <div className="px-4 py-1.5 border-b border-slate-200 bg-slate-50 flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => applyFormat("bold")}
              title="Bold"
              className="p-1.5 rounded hover:bg-slate-200/70 text-slate-700"
            >
              <Bold className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => applyFormat("italic")}
              title="Italic"
              className="p-1.5 rounded hover:bg-slate-200/70 text-slate-700"
            >
              <Italic className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => applyFormat("underline")}
              title="Underline"
              className="p-1.5 rounded hover:bg-slate-200/70 text-slate-700"
            >
              <Underline className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => applyFormat("insertUnorderedList")}
              title="Bullet list"
              className="p-1.5 rounded hover:bg-slate-200/70 text-slate-700"
            >
              <List className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={handleAddLink}
              title="Insert link"
              className="p-1.5 rounded hover:bg-slate-200/70 text-slate-700"
            >
              <Link2 className="w-3.5 h-3.5" />
            </button>
            <div className="h-4 w-px bg-slate-300 mx-1" />
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={handleFilesSelected}
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-200/70 rounded flex items-center gap-1"
            >
              <Paperclip className="w-3.5 h-3.5" />
              Attach files
            </button>
            {signatures.length > 0 && (
              <>
                <div className="h-4 w-px bg-slate-300 mx-1" />
                <select
                  aria-label="Email signature"
                  value={selectedSignatureId}
                  onChange={(e) => handleSignatureChange(e.target.value)}
                  className="px-2 py-1 text-xs bg-white border border-slate-200 rounded text-slate-700"
                >
                  <option value="">No signature</option>
                  {signatures.map((sig) => (
                    <option key={sig.id} value={sig.id}>
                      Signature: {sig.name}
                    </option>
                  ))}
                </select>
              </>
            )}
          </div>

          {error && (
            <div className="px-5 py-2 bg-red-50 border-b border-red-200 text-xs text-red-700">
              {error}
            </div>
          )}
          {statusMsg && (
            <div className="px-5 py-2 bg-blue-50 border-b border-blue-200 text-xs text-blue-800">
              {statusMsg}
            </div>
          )}

          {/* Rich text body */}
          <div
            ref={editorRef}
            contentEditable
            suppressContentEditableWarning
            className="flex-1 min-h-[200px] overflow-y-auto px-5 py-4 text-sm leading-relaxed text-slate-900 focus:outline-none"
          />

          {/* Attached files */}
          {attachments.length > 0 && (
            <div className="px-5 py-2.5 border-t border-slate-200 bg-slate-50 flex flex-wrap gap-2 shrink-0">
              {attachments.map((file, idx) => (
                <div
                  key={`${file.name}-${idx}`}
                  className="inline-flex items-center gap-2 px-2.5 py-1 bg-white border border-slate-200 rounded-md text-xs text-slate-700"
                >
                  <span className="max-w-[160px] truncate">{file.name}</span>
                  <span className="text-slate-400 font-mono tabular-nums">
                    {formatBytes(file.size)}
                  </span>
                  <button
                    type="button"
                    aria-label={`Remove ${file.name}`}
                    onClick={() =>
                      setAttachments((prev) => prev.filter((_, i) => i !== idx))
                    }
                    className="text-slate-400 hover:text-red-600"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* Footer */}
          <div className="px-5 py-3 border-t border-slate-200 bg-slate-50 flex items-center justify-between gap-2 shrink-0 flex-wrap">
            {confirmDiscard ? (
              <div className="flex items-center gap-2 text-xs">
                <span className="text-slate-700 font-medium">
                  Discard this message?
                </span>
                <button
                  type="button"
                  onClick={handleDiscard}
                  className="px-2.5 py-1.5 rounded-md bg-red-600 text-white font-medium hover:bg-red-700"
                >
                  Discard
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDiscard(false)}
                  className="px-2.5 py-1.5 rounded-md border border-slate-300 bg-white text-slate-700 hover:bg-slate-100"
                >
                  Keep editing
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmDiscard(true)}
                className="px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:text-red-600 hover:bg-red-50 rounded-md flex items-center gap-1.5"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Discard
              </button>
            )}

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={savingDraft || sending}
                onClick={handleSaveDraft}
                className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-100 rounded-lg flex items-center gap-1.5 disabled:opacity-50"
              >
                <Save className="w-3.5 h-3.5" />
                {savingDraft ? "Saving..." : "Save draft"}
              </button>
              <button
                type="submit"
                disabled={sending}
                className="px-4 py-2 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-lg flex items-center gap-1.5 disabled:opacity-50"
              >
                <Send className="w-3.5 h-3.5" />
                {sending ? "Sending..." : "Send"}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
