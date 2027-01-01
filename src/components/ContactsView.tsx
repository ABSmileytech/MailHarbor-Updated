import React, { useEffect, useRef, useState } from "react";
import {
  Download,
  FolderPlus,
  Plus,
  Search,
  Star,
  Trash2,
  Upload,
  X,
  Edit3,
  Mail,
} from "lucide-react";
import { apiDownload, apiRequest, ApiError, resolveApiUrl } from "../lib/api";
import type {
  ContactImportPreviewRow,
  PublicContact,
  PublicContactGroup,
  PublicEntitlement,
} from "../shared/types";
import { UpgradeBanner } from "./UpgradeBanner";

interface ContactsViewProps {
  entitlement: PublicEntitlement | null;
  onComposeTo: (email: string) => void;
  onViewPlans: () => void;
  onNotify: (msg: string) => void;
}

interface ImportPreviewPayload {
  rows: ContactImportPreviewRow[];
  totalRows: number;
  validCount: number;
  duplicateCount: number;
  invalidCount: number;
}

const emptyContact = {
  id: "",
  firstName: "",
  lastName: "",
  emailAddress: "",
  phoneNumber: "",
  company: "",
  jobTitle: "",
  notes: "",
  groupId: "",
  isFavorite: false,
};

export function ContactsView({
  entitlement,
  onComposeTo,
  onViewPlans,
  onNotify,
}: ContactsViewProps) {
  const [contacts, setContacts] = useState<PublicContact[]>([]);
  const [groups, setGroups] = useState<PublicContactGroup[]>([]);
  const [search, setSearch] = useState("");
  const [activeGroupId, setActiveGroupId] = useState<string>("");
  const [favoriteOnly, setFavoriteOnly] = useState(false);
  const [selected, setSelected] = useState<PublicContact | null>(null);
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState(emptyContact);
  const [newGroupName, setNewGroupName] = useState("");
  const [importPreview, setImportPreview] = useState<ImportPreviewPayload | null>(null);
  const [skipDuplicates, setSkipDuplicates] = useState(true);
  const [importing, setImporting] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const csvInputRef = useRef<HTMLInputElement>(null);

  const canImport = Boolean(entitlement?.features.includes("contact_import"));

  const load = async (opts?: { q?: string; g?: string; fav?: boolean }) => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      const q = opts?.q ?? search;
      const g = opts?.g ?? activeGroupId;
      const fav = opts?.fav ?? favoriteOnly;
      if (q.trim()) params.set("search", q.trim());
      if (g) params.set("groupId", g);
      if (fav) params.set("favorite", "true");
      const res = await apiRequest<{
        contacts: PublicContact[];
        groups: PublicContactGroup[];
      }>(`/api/contacts?${params.toString()}`);
      setContacts(res.contacts);
      setGroups(res.groups);
      if (selected) {
        const refreshed = res.contacts.find((c) => c.id === selected.id) || null;
        setSelected(refreshed);
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not load contacts.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeGroupId, favoriteOnly]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      const payload = {
        firstName: form.firstName,
        lastName: form.lastName,
        emailAddress: form.emailAddress,
        phoneNumber: form.phoneNumber,
        company: form.company,
        jobTitle: form.jobTitle,
        notes: form.notes,
        groupId: form.groupId || null,
        isFavorite: form.isFavorite,
      };
      if (form.id) {
        await apiRequest(`/api/contacts/${form.id}`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        });
        onNotify("Contact updated.");
      } else {
        await apiRequest("/api/contacts", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        onNotify("Contact added.");
      }
      setEditing(false);
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save contact.");
    }
  };

  const handleToggleFavorite = async (c: PublicContact) => {
    try {
      await apiRequest(`/api/contacts/${c.id}`, {
        method: "PATCH",
        body: JSON.stringify({ isFavorite: !c.isFavorite }),
      });
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Update failed.");
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await apiRequest(`/api/contacts/${id}`, { method: "DELETE" });
      if (selected?.id === id) setSelected(null);
      onNotify("Contact deleted.");
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not delete contact.");
    }
  };

  const handleCreateGroup = async () => {
    if (!newGroupName.trim()) return;
    setError(null);
    try {
      await apiRequest("/api/contacts/groups", {
        method: "POST",
        body: JSON.stringify({ name: newGroupName.trim() }),
      });
      setNewGroupName("");
      onNotify("Group created.");
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not create group.");
    }
  };

  const handleCsvSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setError(null);
    try {
      const data = new FormData();
      data.append("file", file);
      const res = await apiRequest<{ preview: ImportPreviewPayload }>(
        "/api/contacts/import/preview",
        { method: "POST", body: data }
      );
      setImportPreview(res.preview);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not parse CSV file.");
    }
  };

  const handleCommitImport = async () => {
    if (!importPreview) return;
    setImporting(true);
    setError(null);
    try {
      const validRows = importPreview.rows
        .filter((r) => r.valid)
        .map((r) => ({
          firstName: r.firstName,
          lastName: r.lastName,
          email: r.email,
          phone: r.phone,
          company: r.company,
          jobTitle: r.jobTitle,
          notes: r.notes,
          groupName: r.groupName,
          isFavorite: r.isFavorite,
        }));
      const res = await apiRequest<{
        importedCount: number;
        updatedCount: number;
        skippedCount: number;
      }>("/api/contacts/import/commit", {
        method: "POST",
        body: JSON.stringify({ rows: validRows, skipDuplicates }),
      });
      setImportPreview(null);
      onNotify(
        `Imported ${res.importedCount}, updated ${res.updatedCount}, skipped ${res.skippedCount}.`
      );
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Import failed.");
    } finally {
      setImporting(false);
    }
  };

  const handleExportContacts = async () => {
    setExporting(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      if (search.trim()) params.set("search", search.trim());
      if (activeGroupId) params.set("groupId", activeGroupId);
      if (favoriteOnly) params.set("favorite", "true");
      const query = params.toString();
      const stamp = new Date().toISOString().slice(0, 10);
      await apiDownload(
        `/api/contacts/export${query ? `?${query}` : ""}`,
        `mailharbor-contacts-${stamp}.csv`
      );
      onNotify("Contacts exported as CSV.");
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : "Could not export contacts."
      );
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="flex-1 overflow-y-auto bg-slate-50 dark:bg-slate-950 p-6 lg:p-8">
      <div className="max-w-5xl mx-auto space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h1 className="font-display text-xl font-semibold text-slate-900 dark:text-slate-100">
              Contacts
            </h1>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              Organize your internal address book for quick compose suggestions.
              Recipients are never imported automatically.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={exporting || contacts.length === 0}
              onClick={handleExportContacts}
              className="px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 inline-flex items-center gap-1.5"
            >
              <Download className="w-3.5 h-3.5" />
              {exporting ? "Exporting..." : "Export CSV"}
            </button>
            <a
              href={resolveApiUrl("/api/contacts/import/template")}
              download="mailharbor-contacts-template.csv"
              className="px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 inline-flex items-center gap-1.5"
            >
              <Download className="w-3.5 h-3.5" />
              CSV Template
            </a>
            <input
              ref={csvInputRef}
              type="file"
              accept=".csv,text/csv"
              className="hidden"
              onChange={handleCsvSelected}
            />
            <button
              type="button"
              disabled={!canImport}
              onClick={() => csvInputRef.current?.click()}
              className="px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 inline-flex items-center gap-1.5"
            >
              <Upload className="w-3.5 h-3.5" />
              Import CSV
            </button>
            <button
              type="button"
              onClick={() => {
                setForm(emptyContact);
                setEditing(true);
              }}
              className="px-4 py-2 rounded-lg bg-blue-700 hover:bg-blue-800 text-white text-xs font-medium inline-flex items-center gap-1.5"
            >
              <Plus className="w-4 h-4" />
              Add contact
            </button>
          </div>
        </div>

        {!canImport && (
          <UpgradeBanner
            title="CSV contact import"
            description="Bulk import contacts with validation, duplicate detection, and preview before saving."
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

        {/* CSV Import Preview */}
        {importPreview && (
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Import Preview ({importPreview.totalRows} rows)
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  {importPreview.validCount} ready · {importPreview.duplicateCount}{" "}
                  duplicate(s) · {importPreview.invalidCount} invalid
                </p>
              </div>
              <button
                type="button"
                onClick={() => setImportPreview(null)}
                className="p-1 rounded text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="max-h-60 overflow-auto border border-slate-200 dark:border-slate-800 rounded-lg">
              <table className="w-full text-xs text-left">
                <thead className="bg-slate-50 dark:bg-slate-800/70 text-slate-500 dark:text-slate-400">
                  <tr>
                    <th className="px-3 py-2">#</th>
                    <th className="px-3 py-2">Name</th>
                    <th className="px-3 py-2">Email</th>
                    <th className="px-3 py-2">Company</th>
                    <th className="px-3 py-2">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {importPreview.rows.map((r) => (
                    <tr key={r.rowNumber}>
                      <td className="px-3 py-2 font-mono">{r.rowNumber}</td>
                      <td className="px-3 py-2">
                        {`${r.firstName} ${r.lastName}`.trim() || "—"}
                      </td>
                      <td className="px-3 py-2 font-mono">{r.email || "—"}</td>
                      <td className="px-3 py-2">{r.company || "—"}</td>
                      <td className="px-3 py-2">
                        {!r.valid ? (
                          <span className="text-red-600 dark:text-red-400">
                            {r.errors.join(", ")}
                          </span>
                        ) : r.duplicateReason ? (
                          <span className="text-amber-600 dark:text-amber-400">
                            Duplicate ({r.duplicateReason === "existing" ? "existing" : "in CSV"})
                          </span>
                        ) : (
                          <span className="text-emerald-600 dark:text-emerald-400">
                            Ready
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <label className="text-xs text-slate-700 dark:text-slate-300 inline-flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={skipDuplicates}
                  onChange={(e) => setSkipDuplicates(e.target.checked)}
                />
                Skip existing duplicate emails (uncheck to update them)
              </label>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setImportPreview(null)}
                  className="px-3.5 py-2 rounded-lg border border-slate-300 dark:border-slate-700 text-xs"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={importing || importPreview.validCount + importPreview.duplicateCount === 0}
                  onClick={handleCommitImport}
                  className="px-4 py-2 rounded-lg bg-blue-700 hover:bg-blue-800 text-white text-xs font-medium disabled:opacity-50"
                >
                  {importing ? "Importing..." : "Complete import"}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Filter bar & groups */}
        <div className="flex flex-col md:flex-row gap-3">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void load({ q: search });
            }}
            className="flex-1 relative"
          >
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search contacts by name, email, or company..."
              className="w-full pl-9 pr-3.5 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
            />
          </form>
          <select
            value={activeGroupId}
            onChange={(e) => setActiveGroupId(e.target.value)}
            className="px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
          >
            <option value="">All groups</option>
            {groups.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={() => setFavoriteOnly((v) => !v)}
            className={`px-3.5 py-2 rounded-lg border text-xs font-medium inline-flex items-center gap-1.5 ${
              favoriteOnly
                ? "border-amber-400 bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300"
                : "border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300"
            }`}
          >
            <Star className={`w-3.5 h-3.5 ${favoriteOnly ? "fill-current" : ""}`} />
            Favorites
          </button>
        </div>

        {/* Create group quick bar */}
        <div className="flex items-center gap-2">
          <input
            type="text"
            value={newGroupName}
            onChange={(e) => setNewGroupName(e.target.value)}
            placeholder="New group name (e.g. Clients, Vendors)"
            className="max-w-xs flex-1 px-3 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
          />
          <button
            type="button"
            onClick={handleCreateGroup}
            className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium text-slate-700 dark:text-slate-200 inline-flex items-center gap-1.5"
          >
            <FolderPlus className="w-3.5 h-3.5" />
            Add group
          </button>
        </div>

        {/* Edit / Add Contact Modal-like Panel */}
        {editing && (
          <form
            onSubmit={handleSave}
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4"
          >
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                {form.id ? "Edit contact" : "New contact"}
              </h2>
              <button
                type="button"
                onClick={() => setEditing(false)}
                className="p-1 text-slate-500"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="grid sm:grid-cols-2 gap-3">
              <input
                type="text"
                placeholder="First name"
                value={form.firstName}
                onChange={(e) => setForm({ ...form, firstName: e.target.value })}
                className="px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
              />
              <input
                type="text"
                placeholder="Last name"
                value={form.lastName}
                onChange={(e) => setForm({ ...form, lastName: e.target.value })}
                className="px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
              />
              <input
                type="email"
                required
                placeholder="Email address *"
                value={form.emailAddress}
                onChange={(e) => setForm({ ...form, emailAddress: e.target.value })}
                className="px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
              />
              <input
                type="tel"
                placeholder="Phone number"
                value={form.phoneNumber}
                onChange={(e) => setForm({ ...form, phoneNumber: e.target.value })}
                className="px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
              />
              <input
                type="text"
                placeholder="Company"
                value={form.company}
                onChange={(e) => setForm({ ...form, company: e.target.value })}
                className="px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
              />
              <input
                type="text"
                placeholder="Job title"
                value={form.jobTitle}
                onChange={(e) => setForm({ ...form, jobTitle: e.target.value })}
                className="px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
              />
              <select
                value={form.groupId}
                onChange={(e) => setForm({ ...form, groupId: e.target.value })}
                className="px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
              >
                <option value="">No group</option>
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name}
                  </option>
                ))}
              </select>
              <label className="inline-flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 px-1">
                <input
                  type="checkbox"
                  checked={form.isFavorite}
                  onChange={(e) => setForm({ ...form, isFavorite: e.target.checked })}
                />
                Mark as favorite
              </label>
            </div>
            <textarea
              rows={2}
              placeholder="Notes"
              value={form.notes}
              onChange={(e) => setForm({ ...form, notes: e.target.value })}
              className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditing(false)}
                className="px-3.5 py-2 text-xs rounded-lg border border-slate-300 dark:border-slate-700"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="px-4 py-2 text-xs rounded-lg bg-blue-700 text-white font-medium hover:bg-blue-800"
              >
                Save contact
              </button>
            </div>
          </form>
        )}

        {/* Contacts List & Detail */}
        <div className="grid lg:grid-cols-12 gap-5">
          <div className="lg:col-span-7 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl divide-y divide-slate-100 dark:divide-slate-800">
            {loading ? (
              <p className="p-6 text-xs text-slate-500">Loading contacts...</p>
            ) : contacts.length === 0 ? (
              <p className="p-8 text-xs text-slate-500 text-center">
                No contacts found. Add your first contact above.
              </p>
            ) : (
              contacts.map((c) => {
                const displayName =
                  `${c.firstName} ${c.lastName}`.trim() || c.emailAddress;
                return (
                  <div
                    key={c.id}
                    className={`p-3.5 flex items-center justify-between gap-3 hover:bg-slate-50 dark:hover:bg-slate-800/60 cursor-pointer ${
                      selected?.id === c.id ? "bg-blue-50/60 dark:bg-blue-950/30" : ""
                    }`}
                    onClick={() => setSelected(c)}
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-slate-900 dark:text-slate-100 truncate">
                        {displayName}
                      </p>
                      <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                        {c.emailAddress}
                        {c.company ? ` · ${c.company}` : ""}
                      </p>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleToggleFavorite(c);
                        }}
                        aria-label="Toggle favorite"
                        className="p-1.5 rounded text-slate-400 hover:text-amber-500"
                      >
                        <Star
                          className={`w-4 h-4 ${
                            c.isFavorite ? "fill-amber-400 text-amber-400" : ""
                          }`}
                        />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onComposeTo(c.emailAddress);
                        }}
                        aria-label="Send email"
                        className="p-1.5 rounded text-slate-400 hover:text-blue-600"
                      >
                        <Mail className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          <div className="lg:col-span-5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5">
            {!selected ? (
              <p className="text-xs text-slate-500 text-center py-10">
                Select a contact to view details.
              </p>
            ) : (
              <div className="space-y-4">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                      {`${selected.firstName} ${selected.lastName}`.trim() ||
                        selected.emailAddress}
                    </h3>
                    <p className="text-xs text-slate-500 font-mono">
                      {selected.emailAddress}
                    </p>
                  </div>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => {
                        setForm({
                          id: selected.id,
                          firstName: selected.firstName,
                          lastName: selected.lastName,
                          emailAddress: selected.emailAddress,
                          phoneNumber: selected.phoneNumber,
                          company: selected.company,
                          jobTitle: selected.jobTitle,
                          notes: selected.notes,
                          groupId: selected.groupId || "",
                          isFavorite: selected.isFavorite,
                        });
                        setEditing(true);
                      }}
                      className="p-1.5 rounded hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300"
                    >
                      <Edit3 className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDelete(selected.id)}
                      className="p-1.5 rounded hover:bg-red-50 dark:hover:bg-red-950/30 text-slate-400 hover:text-red-600"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>

                <dl className="text-xs space-y-2.5 border-t border-slate-100 dark:border-slate-800 pt-3">
                  <div>
                    <dt className="text-slate-400">Company</dt>
                    <dd className="text-slate-800 dark:text-slate-200 mt-0.5">
                      {selected.company || "—"}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-400">Job Title</dt>
                    <dd className="text-slate-800 dark:text-slate-200 mt-0.5">
                      {selected.jobTitle || "—"}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-400">Phone</dt>
                    <dd className="text-slate-800 dark:text-slate-200 mt-0.5">
                      {selected.phoneNumber || "—"}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-400">Group</dt>
                    <dd className="text-slate-800 dark:text-slate-200 mt-0.5">
                      {selected.groupName || "—"}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-400">Notes</dt>
                    <dd className="text-slate-800 dark:text-slate-200 mt-0.5 whitespace-pre-wrap">
                      {selected.notes || "—"}
                    </dd>
                  </div>
                </dl>

                <button
                  type="button"
                  onClick={() => onComposeTo(selected.emailAddress)}
                  className="w-full py-2 rounded-lg bg-blue-700 hover:bg-blue-800 text-white text-xs font-medium inline-flex items-center justify-center gap-1.5"
                >
                  <Mail className="w-3.5 h-3.5" />
                  Compose email
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
