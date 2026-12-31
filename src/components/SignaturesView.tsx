import React, { useEffect, useState } from "react";
import { Plus, Save, Trash2, Edit3, X } from "lucide-react";
import DOMPurify from "dompurify";
import { apiRequest, ApiError } from "../lib/api";
import type {
  PublicEmailAccount,
  PublicEmailSignature,
  PublicEntitlement,
  SocialLinkItem,
} from "../shared/types";
import { UpgradeBanner } from "./UpgradeBanner";

interface SignaturesViewProps {
  mailboxes: PublicEmailAccount[];
  entitlement: PublicEntitlement | null;
  onSignaturesChanged: (sigs: PublicEmailSignature[]) => void;
  onViewPlans: () => void;
  onNotify: (msg: string) => void;
}

const emptyForm = () => ({
  id: "" as string,
  name: "",
  emailAccountId: "",
  fullName: "",
  jobTitle: "",
  company: "",
  phone: "",
  website: "",
  logoUrl: "",
  socialLinks: [] as SocialLinkItem[],
  htmlContent: "",
  useStructuredFields: true,
  isDefault: false,
  isDefaultReply: false,
  isDefaultForward: false,
});

export function SignaturesView({
  mailboxes,
  entitlement,
  onSignaturesChanged,
  onViewPlans,
  onNotify,
}: SignaturesViewProps) {
  const [signatures, setSignatures] = useState<PublicEmailSignature[]>([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState(emptyForm());
  const [socialDraft, setSocialDraft] = useState({ label: "", url: "" });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canMultiple = Boolean(entitlement?.features.includes("multiple_signatures"));

  const load = async () => {
    setLoading(true);
    try {
      const res = await apiRequest<{ signatures: PublicEmailSignature[] }>(
        "/api/signatures"
      );
      setSignatures(res.signatures);
      onSignaturesChanged(res.signatures);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not load signatures.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const startCreate = () => {
    setError(null);
    setForm({
      ...emptyForm(),
      isDefault: signatures.length === 0,
    });
    setEditing(true);
  };

  const startEdit = (sig: PublicEmailSignature) => {
    setError(null);
    setForm({
      id: sig.id,
      name: sig.name,
      emailAccountId: sig.emailAccountId || "",
      fullName: sig.fullName,
      jobTitle: sig.jobTitle,
      company: sig.company,
      phone: sig.phone,
      website: sig.website,
      logoUrl: sig.logoUrl,
      socialLinks: sig.socialLinks || [],
      htmlContent: sig.htmlContent,
      useStructuredFields: false,
      isDefault: sig.isDefault,
      isDefaultReply: sig.isDefaultReply,
      isDefaultForward: sig.isDefaultForward,
    });
    setEditing(true);
  };

  const handleAddSocial = () => {
    if (!socialDraft.label.trim() || !socialDraft.url.trim()) return;
    setForm((prev) => ({
      ...prev,
      socialLinks: [
        ...prev.socialLinks,
        { label: socialDraft.label.trim(), url: socialDraft.url.trim() },
      ],
    }));
    setSocialDraft({ label: "", url: "" });
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const payload = {
        name: form.name,
        emailAccountId: form.emailAccountId || null,
        fullName: form.fullName,
        jobTitle: form.jobTitle,
        company: form.company,
        phone: form.phone,
        website: form.website,
        logoUrl: form.logoUrl,
        socialLinks: form.socialLinks,
        htmlContent: form.useStructuredFields ? undefined : form.htmlContent,
        useStructuredFields: form.useStructuredFields,
        isDefault: form.isDefault,
        isDefaultReply: form.isDefaultReply,
        isDefaultForward: form.isDefaultForward,
      };
      if (form.id) {
        await apiRequest(`/api/signatures/${form.id}`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        });
        onNotify("Signature updated.");
      } else {
        await apiRequest("/api/signatures", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        onNotify("Signature created.");
      }
      setEditing(false);
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save signature.");
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await apiRequest(`/api/signatures/${id}`, { method: "DELETE" });
      onNotify("Signature deleted.");
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not delete signature.");
    }
  };

  return (
    <div className="flex-1 overflow-y-auto bg-slate-50 dark:bg-slate-950 p-6 lg:p-8">
      <div className="max-w-4xl mx-auto space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h1 className="font-display text-xl font-semibold text-slate-900 dark:text-slate-100">
              Email Signatures
            </h1>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              Auto-insert HTML signatures into new emails, replies, and forwards.
              Previously sent emails are never modified.
            </p>
          </div>
          {!editing && (
            <button
              type="button"
              disabled={!canMultiple && signatures.length >= 1}
              onClick={startCreate}
              className="px-4 py-2 rounded-lg bg-blue-700 hover:bg-blue-800 disabled:bg-slate-300 dark:disabled:bg-slate-800 disabled:text-slate-500 text-white text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <Plus className="w-4 h-4" />
              New signature
            </button>
          )}
        </div>

        {!canMultiple && (
          <UpgradeBanner
            title="Multiple email signatures"
            description="Your Free plan includes 1 custom signature. Upgrade to create separate signatures for each department or mailbox."
            requiredPlan="Starter"
            currentPlan={entitlement?.planType}
            onViewPlans={onViewPlans}
          />
        )}

        {error && (
          <div className="rounded-lg border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 px-4 py-2.5 text-xs text-red-700 dark:text-red-300">
            {error}
          </div>
        )}

        {editing ? (
          <form
            onSubmit={handleSave}
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-5"
          >
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                {form.id ? "Edit signature" : "Create signature"}
              </h2>
              <button
                type="button"
                onClick={() => setEditing(false)}
                className="p-1 rounded text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                  Signature label
                </label>
                <input
                  type="text"
                  required
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  placeholder="Business Default"
                  className="w-full px-3.5 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                  Assign to mailbox (optional)
                </label>
                <select
                  value={form.emailAccountId}
                  onChange={(e) =>
                    setForm({ ...form, emailAccountId: e.target.value })
                  }
                  className="w-full px-3.5 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                >
                  <option value="">All mailboxes</option>
                  {mailboxes.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.displayName} ({m.emailAddress})
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="flex items-center gap-2 text-xs">
              <button
                type="button"
                onClick={() => setForm({ ...form, useStructuredFields: true })}
                className={`px-3 py-1.5 rounded-md font-medium ${
                  form.useStructuredFields
                    ? "bg-blue-700 text-white"
                    : "bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300"
                }`}
              >
                Builder fields
              </button>
              <button
                type="button"
                onClick={() => setForm({ ...form, useStructuredFields: false })}
                className={`px-3 py-1.5 rounded-md font-medium ${
                  !form.useStructuredFields
                    ? "bg-blue-700 text-white"
                    : "bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300"
                }`}
              >
                Custom HTML
              </button>
            </div>

            {form.useStructuredFields ? (
              <div className="space-y-4">
                <div className="grid sm:grid-cols-2 gap-4">
                  <input
                    type="text"
                    placeholder="Full name"
                    value={form.fullName}
                    onChange={(e) => setForm({ ...form, fullName: e.target.value })}
                    className="px-3.5 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                  />
                  <input
                    type="text"
                    placeholder="Job title"
                    value={form.jobTitle}
                    onChange={(e) => setForm({ ...form, jobTitle: e.target.value })}
                    className="px-3.5 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                  />
                  <input
                    type="text"
                    placeholder="Company"
                    value={form.company}
                    onChange={(e) => setForm({ ...form, company: e.target.value })}
                    className="px-3.5 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                  />
                  <input
                    type="text"
                    placeholder="Phone number"
                    value={form.phone}
                    onChange={(e) => setForm({ ...form, phone: e.target.value })}
                    className="px-3.5 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                  />
                  <input
                    type="url"
                    placeholder="Website (https://...)"
                    value={form.website}
                    onChange={(e) => setForm({ ...form, website: e.target.value })}
                    className="px-3.5 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                  />
                  <input
                    type="url"
                    placeholder="Logo image URL (https://...)"
                    value={form.logoUrl}
                    onChange={(e) => setForm({ ...form, logoUrl: e.target.value })}
                    className="px-3.5 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                  />
                </div>

                {/* Social links */}
                <div className="space-y-2">
                  <p className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    Social links
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {form.socialLinks.map((link, idx) => (
                      <span
                        key={`${link.label}-${idx}`}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-slate-100 dark:bg-slate-800 text-xs text-slate-700 dark:text-slate-300"
                      >
                        {link.label}
                        <button
                          type="button"
                          onClick={() =>
                            setForm((p) => ({
                              ...p,
                              socialLinks: p.socialLinks.filter((_, i) => i !== idx),
                            }))
                          }
                          className="text-slate-400 hover:text-red-500"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <input
                      type="text"
                      placeholder="Label (e.g. LinkedIn)"
                      value={socialDraft.label}
                      onChange={(e) =>
                        setSocialDraft({ ...socialDraft, label: e.target.value })
                      }
                      className="sm:w-40 px-3 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                    />
                    <input
                      type="url"
                      placeholder="https://linkedin.com/in/..."
                      value={socialDraft.url}
                      onChange={(e) =>
                        setSocialDraft({ ...socialDraft, url: e.target.value })
                      }
                      className="flex-1 px-3 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                    />
                    <button
                      type="button"
                      onClick={handleAddSocial}
                      className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
                    >
                      Add
                    </button>
                  </div>
                </div>
              </div>
            ) : (
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                  HTML Signature (sanitized automatically on save)
                </label>
                <textarea
                  rows={6}
                  value={form.htmlContent}
                  onChange={(e) =>
                    setForm({ ...form, htmlContent: e.target.value })
                  }
                  placeholder="<div><strong>Jane Doe</strong><br/>Sales Lead</div>"
                  className="w-full px-3.5 py-2 text-xs font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                />
              </div>
            )}

            <div className="flex flex-wrap gap-5 pt-2 text-xs text-slate-700 dark:text-slate-300">
              <label className="inline-flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={form.isDefault}
                  onChange={(e) => setForm({ ...form, isDefault: e.target.checked })}
                />
                Default for new messages
              </label>
              <label className="inline-flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={form.isDefaultReply}
                  onChange={(e) =>
                    setForm({ ...form, isDefaultReply: e.target.checked })
                  }
                />
                Default for replies
              </label>
              <label className="inline-flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={form.isDefaultForward}
                  onChange={(e) =>
                    setForm({ ...form, isDefaultForward: e.target.checked })
                  }
                />
                Default for forwards
              </label>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setEditing(false)}
                className="px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving}
                className="px-4 py-2 rounded-lg bg-blue-700 hover:bg-blue-800 text-white text-xs font-medium inline-flex items-center gap-1.5"
              >
                <Save className="w-3.5 h-3.5" />
                {saving ? "Saving..." : "Save signature"}
              </button>
            </div>
          </form>
        ) : loading ? (
          <p className="text-sm text-slate-500">Loading signatures...</p>
        ) : signatures.length === 0 ? (
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-10 text-center">
            <p className="text-sm font-medium text-slate-700 dark:text-slate-200">
              No email signatures yet
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              Create your first HTML signature with your name, role, website, and
              social links.
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            {signatures.map((sig) => {
              const mb = mailboxes.find((m) => m.id === sig.emailAccountId);
              return (
                <div
                  key={sig.id}
                  className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                    <div>
                      <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                        {sig.name}
                      </p>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                        {mb ? `Assigned to ${mb.emailAddress}` : "All mailboxes"}
                        {sig.isDefault ? " · Default (New)" : ""}
                        {sig.isDefaultReply ? " · Default (Reply)" : ""}
                        {sig.isDefaultForward ? " · Default (Forward)" : ""}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => startEdit(sig)}
                        className="px-2.5 py-1.5 rounded-md border border-slate-200 dark:border-slate-700 text-xs text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 inline-flex items-center gap-1"
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                        Edit
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDelete(sig.id)}
                        className="p-1.5 rounded-md text-slate-400 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-950/30"
                        aria-label={`Delete ${sig.name}`}
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                  <div
                    className="rounded-lg border border-slate-100 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/50 p-3 text-xs text-slate-800 dark:text-slate-200"
                    dangerouslySetInnerHTML={{
                      __html: DOMPurify.sanitize(sig.htmlContent || ""),
                    }}
                  />
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
