import { useCallback, useEffect, useState } from "react";
import { Menu, Plus, Trash2 } from "lucide-react";
import { apiDownload, apiRequest, ApiError, setSessionToken } from "./lib/api";
import { formatFullDate } from "./lib/sanitize";
import type {
  MessageDetail,
  MessageSummary,
  PublicDraft,
  PublicEmailAccount,
  PublicEmailSignature,
  PublicEntitlement,
  PublicFolder,
  PublicTenant,
  PublicUsage,
  PublicUser,
  PublicUserPreferences,
  SessionScope,
} from "./shared/types";
import { AuthScreen } from "./components/AuthScreen";
import { Sidebar, type AppView } from "./components/Sidebar";
import { MessageList } from "./components/MessageList";
import { ReadingPane } from "./components/ReadingPane";
import {
  ComposeModal,
  type ComposeInitialState,
} from "./components/ComposeModal";
import { ConnectAccountModal } from "./components/ConnectAccountModal";
import { SettingsView } from "./components/SettingsView";
import { ProfileView } from "./components/ProfileView";
import { SignaturesView } from "./components/SignaturesView";
import { ContactsView } from "./components/ContactsView";
import { PreferencesView } from "./components/PreferencesView";
import { SecurityView } from "./components/SecurityView";
import { WorkspaceView } from "./components/WorkspaceView";
import { PlansView } from "./components/PlansView";
import { PWAInstallButton } from "./components/PWAInstallButton";
import { OfflineIndicator } from "./components/OfflineIndicator";

export default function App() {
  const [booting, setBooting] = useState(true);
  const [user, setUser] = useState<PublicUser | null>(null);
  const [tenant, setTenant] = useState<PublicTenant | null>(null);
  const [sessionScope, setSessionScope] = useState<SessionScope>("user");
  const [scopedMailboxId, setScopedMailboxId] = useState<string | null>(null);
  const [entitlement, setEntitlement] = useState<PublicEntitlement | null>(null);
  const [usage, setUsage] = useState<PublicUsage | null>(null);
  const [verificationPreview, setVerificationPreview] = useState<
    string | undefined
  >();

  const [mailboxes, setMailboxes] = useState<PublicEmailAccount[]>([]);
  const [activeMailboxId, setActiveMailboxId] = useState<string | null>(null);
  const [folders, setFolders] = useState<PublicFolder[]>([]);
  const [activeFolderPath, setActiveFolderPath] = useState<string>("INBOX");

  const [messages, setMessages] = useState<MessageSummary[]>([]);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [messagesError, setMessagesError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [page, setPage] = useState(1);
  const [pageSize] = useState(25);
  const [totalMessages, setTotalMessages] = useState(0);
  const [hasMore, setHasMore] = useState(false);

  const [selectedUid, setSelectedUid] = useState<number | null>(null);
  const [selectedMessage, setSelectedMessage] = useState<MessageDetail | null>(
    null
  );
  const [detailLoading, setDetailLoading] = useState(false);

  const [drafts, setDrafts] = useState<PublicDraft[]>([]);
  const [signatures, setSignatures] = useState<PublicEmailSignature[]>([]);
  const [preferences, setPreferences] = useState<PublicUserPreferences | null>(
    null
  );
  const [activeView, setActiveView] = useState<AppView>("mail");
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [composeState, setComposeState] = useState<ComposeInitialState | null>(
    null
  );
  const [connectOpen, setConnectOpen] = useState(false);
  const [exportingMbox, setExportingMbox] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  // Sync Tailwind v4 class-based dark mode with persisted user preference
  useEffect(() => {
    const theme = preferences?.theme || "light";
    const apply = () => {
      const dark =
        theme === "dark" ||
        (theme === "system" &&
          window.matchMedia("(prefers-color-scheme: dark)").matches);
      document.documentElement.classList.toggle("dark", dark);
    };
    apply();
    if (theme === "system") {
      const mq = window.matchMedia("(prefers-color-scheme: dark)");
      mq.addEventListener("change", apply);
      return () => mq.removeEventListener("change", apply);
    }
  }, [preferences?.theme]);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => {
      setToast((prev) => (prev === msg ? null : prev));
    }, 3500);
  }, []);

  const loadMailboxesAndDrafts = useCallback(async (scope?: SessionScope) => {
    const [mbRes, drRes] = await Promise.all([
      apiRequest<{
        mailboxes: PublicEmailAccount[];
        entitlement: PublicEntitlement;
        usage: PublicUsage;
      }>("/api/mailboxes"),
      apiRequest<{ drafts: PublicDraft[] }>("/api/drafts"),
    ]);
    setMailboxes(mbRes.mailboxes);
    setEntitlement(mbRes.entitlement);
    setUsage(mbRes.usage);
    setDrafts(drRes.drafts);
    setActiveMailboxId((prev) => {
      if (prev && mbRes.mailboxes.some((m) => m.id === prev)) return prev;
      return mbRes.mailboxes[0]?.id ?? null;
    });

    if (scope !== "mailbox") {
      Promise.all([
        apiRequest<{ signatures: PublicEmailSignature[] }>("/api/signatures"),
        apiRequest<{ preferences: PublicUserPreferences }>("/api/preferences"),
      ])
        .then(([sigRes, prefRes]) => {
          setSignatures(sigRes.signatures);
          setPreferences(prefRes.preferences);
        })
        .catch(() => {
          // Non-fatal on boot
        });
    }
  }, []);

  const loadFolders = useCallback(async (accountId: string, sync = false) => {
    try {
      const res = await apiRequest<{ folders: PublicFolder[] }>(
        sync
          ? `/api/mailboxes/${encodeURIComponent(accountId)}/sync`
          : `/api/mailboxes/${encodeURIComponent(accountId)}/folders`,
        sync ? { method: "POST" } : undefined
      );
      setFolders(res.folders);
      const inbox = res.folders.find((f) => f.role === "inbox");
      if (inbox) setActiveFolderPath(inbox.path);
    } catch {
      setFolders([]);
    }
  }, []);

  const loadMessages = useCallback(
    async (
      accountId: string,
      folderPath: string,
      opts?: { page?: number; search?: string; unread?: boolean }
    ) => {
      const targetPage = opts?.page ?? page;
      const targetSearch = opts?.search ?? searchQuery;
      const targetUnread = opts?.unread ?? unreadOnly;

      setMessagesLoading(true);
      setMessagesError(null);
      try {
        const params = new URLSearchParams({
          folder: folderPath,
          page: String(targetPage),
          pageSize: String(pageSize),
        });
        if (targetSearch.trim()) params.set("search", targetSearch.trim());
        if (targetUnread) params.set("unreadOnly", "true");

        const res = await apiRequest<{
          messages: MessageSummary[];
          total: number;
          page: number;
          pageSize: number;
          hasMore: boolean;
        }>(`/api/messages/${encodeURIComponent(accountId)}?${params.toString()}`);

        setMessages(res.messages);
        setTotalMessages(res.total);
        setHasMore(res.hasMore);
        setPage(res.page);
      } catch (err) {
        setMessagesError(
          err instanceof ApiError
            ? err.message
            : "Could not load folder messages."
        );
        setMessages([]);
      } finally {
        setMessagesLoading(false);
      }
    },
    [page, pageSize, searchQuery, unreadOnly]
  );

  // Restore existing cookie session if present
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const me = await apiRequest<{
          sessionScope?: SessionScope;
          scopedMailboxId?: string | null;
          user: PublicUser;
          tenant: PublicTenant;
          entitlement: PublicEntitlement;
          usage: PublicUsage;
        }>("/api/auth/me");
        if (!active) return;
        setSessionScope(me.sessionScope ?? "user");
        setScopedMailboxId(me.scopedMailboxId ?? null);
        setUser(me.user);
        setTenant(me.tenant);
        setEntitlement(me.entitlement);
        setUsage(me.usage);
        await loadMailboxesAndDrafts(me.sessionScope ?? "user");
      } catch {
        // Not signed in
      } finally {
        if (active) setBooting(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [loadMailboxesAndDrafts]);

  // Load folders and messages when active mailbox changes
  useEffect(() => {
    if (!user || !activeMailboxId) return;
    setSelectedUid(null);
    setSelectedMessage(null);
    setPage(1);
    void loadFolders(activeMailboxId, false);
    void loadMessages(activeMailboxId, activeFolderPath, { page: 1 });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, activeMailboxId]);

  const handleAuthenticated = async (res: {
    sessionScope?: SessionScope;
    scopedMailboxId?: string | null;
    user: PublicUser;
    tenant: PublicTenant;
    entitlement: PublicEntitlement;
    usage: PublicUsage;
    verificationCodePreview?: string;
    verificationTokenPreview?: string;
  }) => {
    setSessionScope(res.sessionScope ?? "user");
    setScopedMailboxId(res.scopedMailboxId ?? null);
    setUser(res.user);
    setTenant(res.tenant);
    setEntitlement(res.entitlement);
    setUsage(res.usage);
    setVerificationPreview(
      res.verificationCodePreview ?? res.verificationTokenPreview
    );
    await loadMailboxesAndDrafts(res.sessionScope ?? "user");
  };

  const handleLogout = async () => {
    try {
      await apiRequest("/api/auth/logout", { method: "POST" });
    } catch {
      // clear local state regardless
    }
    setSessionToken(null);
    setSessionScope("user");
    setScopedMailboxId(null);
    setUser(null);
    setTenant(null);
    setMailboxes([]);
    setActiveMailboxId(null);
    setFolders([]);
    setMessages([]);
    setSelectedMessage(null);
    setSelectedUid(null);
    setDrafts([]);
  };

  const handleMailboxUpdated = useCallback(
    (updated: PublicEmailAccount) => {
      setMailboxes((prev) =>
        prev.map((m) => (m.id === updated.id ? updated : m))
      );
      if (sessionScope === "mailbox" && scopedMailboxId === updated.id) {
        setUser((prev) =>
          prev
            ? {
                ...prev,
                fullName: updated.displayName || updated.emailAddress,
              }
            : prev
        );
      }
    },
    [scopedMailboxId, sessionScope]
  );

  const handleSelectFolder = (path: string) => {
    setActiveView("mail");
    setActiveFolderPath(path);
    setSelectedUid(null);
    setSelectedMessage(null);
    setPage(1);
    if (activeMailboxId) {
      void loadMessages(activeMailboxId, path, { page: 1 });
    }
  };

  const handleSelectMessage = async (msg: MessageSummary) => {
    if (!activeMailboxId) return;
    setSelectedUid(msg.uid);
    setDetailLoading(true);
    try {
      const params = new URLSearchParams({ folder: activeFolderPath });
      const res = await apiRequest<{ message: MessageDetail }>(
        `/api/messages/${encodeURIComponent(activeMailboxId)}/${msg.uid}?${params.toString()}`
      );
      setSelectedMessage(res.message);
      setMessages((prev) =>
        prev.map((m) => (m.uid === msg.uid ? { ...m, seen: true } : m))
      );
    } catch (err) {
      showToast(
        err instanceof ApiError ? err.message : "Could not open message."
      );
    } finally {
      setDetailLoading(false);
    }
  };

  const handleToggleStar = async (msg: MessageSummary) => {
    if (!activeMailboxId) return;
    const action = msg.flagged ? "unstar" : "star";
    setMessages((prev) =>
      prev.map((m) =>
        m.uid === msg.uid ? { ...m, flagged: !msg.flagged } : m
      )
    );
    if (selectedMessage?.uid === msg.uid) {
      setSelectedMessage({ ...selectedMessage, flagged: !msg.flagged });
    }
    try {
      await apiRequest(
        `/api/messages/${encodeURIComponent(activeMailboxId)}/${msg.uid}/flags`,
        {
          method: "PATCH",
          body: JSON.stringify({ folder: activeFolderPath, action }),
        }
      );
    } catch {
      showToast("Could not update star flag.");
    }
  };

  const handleFlagAction = async (
    action: "read" | "unread" | "star" | "unstar"
  ) => {
    if (!activeMailboxId || !selectedMessage) return;
    try {
      await apiRequest(
        `/api/messages/${encodeURIComponent(activeMailboxId)}/${selectedMessage.uid}/flags`,
        {
          method: "PATCH",
          body: JSON.stringify({ folder: activeFolderPath, action }),
        }
      );
      if (action === "star" || action === "unstar") {
        const flagged = action === "star";
        setSelectedMessage({ ...selectedMessage, flagged });
        setMessages((prev) =>
          prev.map((m) =>
            m.uid === selectedMessage.uid ? { ...m, flagged } : m
          )
        );
      } else {
        const seen = action === "read";
        setSelectedMessage({ ...selectedMessage, seen });
        setMessages((prev) =>
          prev.map((m) => (m.uid === selectedMessage.uid ? { ...m, seen } : m))
        );
        if (action === "unread") showToast("Marked as unread.");
      }
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : "Action failed.");
    }
  };

  const handleMove = async (toFolder: string) => {
    if (!activeMailboxId || !selectedMessage) return;
    try {
      await apiRequest(
        `/api/messages/${encodeURIComponent(activeMailboxId)}/${selectedMessage.uid}/move`,
        {
          method: "POST",
          body: JSON.stringify({ fromFolder: activeFolderPath, toFolder }),
        }
      );
      setMessages((prev) => prev.filter((m) => m.uid !== selectedMessage.uid));
      setSelectedMessage(null);
      setSelectedUid(null);
      showToast(`Moved to ${toFolder}.`);
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : "Move failed.");
    }
  };

  const handleArchive = async () => {
    if (!activeMailboxId || !selectedMessage) return;
    try {
      await apiRequest(
        `/api/messages/${encodeURIComponent(activeMailboxId)}/${selectedMessage.uid}/archive`,
        {
          method: "POST",
          body: JSON.stringify({ folder: activeFolderPath }),
        }
      );
      setMessages((prev) => prev.filter((m) => m.uid !== selectedMessage.uid));
      setSelectedMessage(null);
      setSelectedUid(null);
      showToast("Message archived.");
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : "Archive failed.");
    }
  };

  const handleDelete = async () => {
    if (!activeMailboxId || !selectedMessage) return;
    try {
      const params = new URLSearchParams({ folder: activeFolderPath });
      await apiRequest(
        `/api/messages/${encodeURIComponent(activeMailboxId)}/${selectedMessage.uid}?${params.toString()}`,
        { method: "DELETE" }
      );
      setMessages((prev) => prev.filter((m) => m.uid !== selectedMessage.uid));
      setSelectedMessage(null);
      setSelectedUid(null);
      showToast("Message deleted.");
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : "Delete failed.");
    }
  };

  const handleExportMbox = async () => {
    if (!activeMailboxId) return;
    setExportingMbox(true);
    try {
      const params = new URLSearchParams({ folder: activeFolderPath });
      const stamp = new Date().toISOString().slice(0, 10);
      const { headers } = await apiDownload(
        `/api/messages/${encodeURIComponent(activeMailboxId)}/export.mbox?${params.toString()}`,
        `mailharbor-${stamp}.mbox`
      );
      const exported = headers.get("x-export-message-count");
      const truncated = headers.get("x-export-truncated") === "true";
      if (exported) {
        showToast(
          truncated
            ? `Exported most recent ${exported} messages as .mbox.`
            : `Exported ${exported} message${exported === "1" ? "" : "s"} as .mbox.`
        );
      } else {
        showToast("Emails exported as .mbox.");
      }
    } catch (err) {
      showToast(
        err instanceof ApiError ? err.message : "Could not export emails as .mbox."
      );
    } finally {
      setExportingMbox(false);
    }
  };

  const handleReplyCompose = (
    mode: "reply" | "reply_all" | "forward",
    msg: MessageDetail
  ) => {
    const activeMb = mailboxes.find((m) => m.id === activeMailboxId);
    const senderAddr = msg.replyTo[0]?.address || msg.from[0]?.address || "";
    const ccAll =
      mode === "reply_all"
        ? [...msg.to, ...msg.cc]
            .map((a) => a.address)
            .filter(
              (addr) =>
                addr &&
                addr.toLowerCase() !== senderAddr.toLowerCase() &&
                addr.toLowerCase() !== activeMb?.emailAddress.toLowerCase()
            )
            .join(", ")
        : "";

    const subjectPrefix = mode === "forward" ? "Fwd: " : "Re: ";
    const normalizedSubj = msg.subject.toLowerCase().startsWith(subjectPrefix.trim().toLowerCase())
      ? msg.subject
      : `${subjectPrefix}${msg.subject}`;

    const quotedHeader =
      mode === "forward"
        ? `<br/><br/><div style="color:#475569;border-top:1px solid #cbd5e1;padding-top:10px;"><strong>Forwarded message</strong><br/>From: ${msg.from.map((a) => a.address).join(", ")}<br/>Date: ${formatFullDate(msg.date)}<br/>Subject: ${msg.subject}</div>`
        : `<br/><br/><div style="color:#475569;border-left:2px solid #cbd5e1;padding-left:10px;">On ${formatFullDate(msg.date)}, ${senderAddr} wrote:<br/></div>`;

    const escapedText = (msg.text || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");

    setComposeState({
      composeMode: mode === "forward" ? "forward" : "reply",
      fromAccountId: activeMailboxId || mailboxes[0]?.id || "",
      to: mode === "forward" ? "" : senderAddr,
      cc: ccAll,
      bcc: "",
      subject: normalizedSubj,
      bodyHtml: quotedHeader + (msg.html || `<pre>${escapedText}</pre>`),
      inReplyTo: mode === "forward" ? null : msg.messageId,
      references:
        mode === "forward"
          ? null
          : [...msg.references, msg.messageId].filter(Boolean).join(" "),
    });
  };

  if (booting) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center">
        <p className="text-sm text-slate-500">Loading workspace...</p>
      </div>
    );
  }

  if (!user || !tenant) {
    return (
      <>
        <AuthScreen onAuthenticated={handleAuthenticated} />
        <OfflineIndicator />
      </>
    );
  }

  const activeFolderObj = folders.find((f) => f.path === activeFolderPath);
  const activeFolderName = activeFolderObj?.name || activeFolderPath;

  return (
    <div className="h-screen flex flex-col overflow-hidden bg-slate-50">
      {/* Mobile Header */}
      <header className="lg:hidden h-14 px-4 bg-white border-b border-slate-200 flex items-center justify-between gap-3 shrink-0">
        <button
          type="button"
          onClick={() => setMobileMenuOpen(true)}
          aria-label="Open navigation"
          className="p-1.5 -ml-1.5 rounded-md text-slate-700 hover:bg-slate-100"
        >
          <Menu className="w-5 h-5" />
        </button>
        <span className="font-display text-sm font-semibold text-slate-900 truncate">
          {activeView === "settings"
            ? sessionScope === "mailbox"
              ? "Profile"
              : "Settings"
            : activeView === "drafts"
              ? "Drafts"
              : activeView === "team"
                ? "Team"
                : activeView === "plans"
                  ? "Plans"
                  : activeFolderName}
        </span>
        <div className="flex items-center gap-1.5 shrink-0">
          <PWAInstallButton variant="compact" />
          {sessionScope === "user" ? (
            <button
              type="button"
              onClick={() => setConnectOpen(true)}
              aria-label="Connect email account"
              className="p-1.5 rounded-md text-blue-700 hover:bg-blue-50"
            >
              <Plus className="w-5 h-5" />
            </button>
          ) : null}
        </div>
      </header>

      <div className="flex-1 flex min-h-0">
        <Sidebar
          tenant={tenant}
          user={user}
          sessionScope={sessionScope}
          mailboxes={mailboxes}
          activeMailboxId={activeMailboxId}
          folders={folders}
          activeFolderPath={activeFolderPath}
          activeView={activeView}
          draftsCount={drafts.length}
          usage={usage}
          mobileOpen={mobileMenuOpen}
          onCloseMobile={() => setMobileMenuOpen(false)}
          onSelectMailbox={(id) => {
            setActiveView("mail");
            setActiveMailboxId(id);
          }}
          onSelectFolder={handleSelectFolder}
          onSelectView={setActiveView}
          onOpenCompose={() =>
            setComposeState({
              composeMode: "new",
              fromAccountId:
                preferences?.defaultMailboxId ||
                activeMailboxId ||
                mailboxes[0]?.id ||
                "",
              to: "",
              cc: "",
              bcc: "",
              subject: "",
              bodyHtml: "",
            })
          }
          onOpenConnect={() => setConnectOpen(true)}
          onOpenSettings={() => setActiveView("settings")}
          onOpenDrafts={() => setActiveView("drafts")}
          onLogout={handleLogout}
        />

        <main className="flex-1 flex min-w-0 min-h-0 overflow-hidden">
          {activeView === "profile" ? (
            <ProfileView
              onProfileUpdated={(profile) =>
                setUser((prev) =>
                  prev
                    ? {
                        ...prev,
                        fullName: profile.displayName || prev.fullName,
                        profileAvatarUrl: profile.avatarUrl,
                      }
                    : prev
                )
              }
              onNotify={showToast}
            />
          ) : activeView === "signatures" ? (
            <SignaturesView
              mailboxes={mailboxes}
              entitlement={entitlement}
              onSignaturesChanged={setSignatures}
              onViewPlans={() => setActiveView("plans")}
              onNotify={showToast}
            />
          ) : activeView === "contacts" ? (
            <ContactsView
              entitlement={entitlement}
              onComposeTo={(email) =>
                setComposeState({
                  composeMode: "new",
                  fromAccountId:
                    preferences?.defaultMailboxId ||
                    activeMailboxId ||
                    mailboxes[0]?.id ||
                    "",
                  to: email,
                  cc: "",
                  bcc: "",
                  subject: "",
                  bodyHtml: "",
                })
              }
              onViewPlans={() => setActiveView("plans")}
              onNotify={showToast}
            />
          ) : activeView === "preferences" ? (
            <PreferencesView
              mailboxes={mailboxes}
              signatures={signatures}
              onPreferencesSaved={setPreferences}
              onNotify={showToast}
            />
          ) : activeView === "security" ? (
            <SecurityView onNotify={showToast} />
          ) : activeView === "team" ? (
            <WorkspaceView
              currentUserId={user.id}
              currentRole={user.role || "member"}
              mailboxes={mailboxes}
              entitlement={entitlement}
              usage={usage}
              onViewPlans={() => setActiveView("plans")}
              onNotify={showToast}
            />
          ) : activeView === "plans" ? (
            <PlansView
              tenant={tenant}
              currentRole={user.role || "member"}
              entitlement={entitlement}
              usage={usage}
              onEntitlementUpdated={(payload) => {
                setEntitlement(payload.entitlement);
                setUsage(payload.usage);
                if (payload.externalTenantId) {
                  setTenant((prev) =>
                    prev
                      ? { ...prev, externalTenantId: payload.externalTenantId! }
                      : prev
                  );
                }
              }}
              onNotify={showToast}
            />
          ) : activeView === "settings" ? (
            <SettingsView
              tenant={tenant}
              user={user}
              sessionScope={sessionScope}
              mailboxes={mailboxes}
              entitlement={entitlement}
              usage={usage}
              verificationTokenPreview={verificationPreview}
              onEmailVerified={(updated) => setUser(updated)}
              onOpenConnect={() => setConnectOpen(true)}
              onMailboxUpdated={handleMailboxUpdated}
              onDisconnectMailbox={async (accountId) => {
                const res = await apiRequest<{
                  entitlement: PublicEntitlement;
                  usage: PublicUsage;
                }>(`/api/mailboxes/${accountId}`, { method: "DELETE" });
                setEntitlement(res.entitlement);
                setUsage(res.usage);
                setMailboxes((prev) => {
                  const next = prev.filter((m) => m.id !== accountId);
                  if (activeMailboxId === accountId) {
                    setActiveMailboxId(next[0]?.id ?? null);
                  }
                  return next;
                });
                showToast("Email account disconnected.");
              }}
              onSyncMailbox={async (accountId) => {
                await loadFolders(accountId, true);
                showToast("Folders synchronized.");
              }}
              onSetPrimaryMailbox={async (accountId) => {
                await apiRequest(`/api/mailboxes/${accountId}`, {
                  method: "PATCH",
                  body: JSON.stringify({ isPrimary: true }),
                });
                await loadMailboxesAndDrafts();
                showToast("Primary mailbox updated.");
              }}
              onNotify={showToast}
            />
          ) : activeView === "drafts" ? (
            <div className="flex-1 bg-white overflow-y-auto p-6 lg:p-8">
              <div className="max-w-3xl mx-auto">
                <h1 className="font-display text-xl font-semibold text-slate-900">
                  Drafts
                </h1>
                <p className="text-xs text-slate-500 mt-0.5 mb-6">
                  Saved drafts are tied to their originating email account.
                </p>
                {drafts.length === 0 ? (
                  <div className="border border-slate-200 rounded-xl p-10 text-center">
                    <p className="text-sm font-medium text-slate-700">
                      No saved drafts
                    </p>
                    <p className="text-xs text-slate-500 mt-1">
                      Start composing an email and choose Save draft to resume later.
                    </p>
                  </div>
                ) : (
                  <div className="border border-slate-200 rounded-xl divide-y divide-slate-100">
                    {drafts.map((d) => {
                      const mb = mailboxes.find(
                        (m) => m.id === d.emailAccountId
                      );
                      return (
                        <div
                          key={d.id}
                          className="p-4 flex items-center justify-between gap-4 hover:bg-slate-50"
                        >
                          <button
                            type="button"
                            onClick={() =>
                              setComposeState({
                                draftId: d.id,
                                fromAccountId: d.emailAccountId,
                                to: d.toAddresses.join(", "),
                                cc: d.ccAddresses.join(", "),
                                bcc: d.bccAddresses.join(", "),
                                subject: d.subject,
                                bodyHtml: d.bodyHtml || d.bodyText,
                                inReplyTo: d.inReplyTo,
                                references: d.referencesHeader,
                              })
                            }
                            className="flex-1 text-left min-w-0"
                          >
                            <p className="text-sm font-semibold text-slate-900 truncate">
                              {d.subject || "(No subject)"}
                            </p>
                            <p className="text-xs text-slate-500 truncate mt-0.5">
                              From {mb?.emailAddress || "Unknown"} · To{" "}
                              {d.toAddresses.join(", ") || "—"}
                            </p>
                          </button>
                          <div className="flex items-center gap-3 shrink-0">
                            <span className="text-xs font-mono tabular-nums text-slate-400">
                              {formatFullDate(d.updatedAt)}
                            </span>
                            <button
                              type="button"
                              aria-label="Delete draft"
                              onClick={async () => {
                                await apiRequest(`/api/drafts/${d.id}`, {
                                  method: "DELETE",
                                });
                                setDrafts((prev) =>
                                  prev.filter((x) => x.id !== d.id)
                                );
                              }}
                              className="p-1.5 rounded text-slate-400 hover:text-red-600 hover:bg-red-50"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          ) : mailboxes.length === 0 ? (
            <div className="flex-1 flex items-center justify-center p-8 bg-slate-50">
              <div className="max-w-md w-full bg-white border border-slate-200 rounded-xl p-8 text-center">
                <h1 className="font-display text-xl font-semibold text-slate-900">
                  Connect your first email account
                </h1>
                <p className="text-sm text-slate-500 mt-2 leading-relaxed">
                  Link your existing business mailbox via IMAP and SMTP to start
                  reading, searching, and sending messages from MailHarbor.
                </p>
                <p className="text-xs text-slate-400 mt-3 tabular-nums">
                  Your {entitlement?.planType || "free"} workspace supports up to{" "}
                  {entitlement?.maxMailboxes || 4} connected email accounts.
                </p>
                <button
                  type="button"
                  onClick={() => setConnectOpen(true)}
                  className="mt-6 px-5 py-2.5 text-sm font-medium bg-blue-700 hover:bg-blue-800 text-white rounded-lg inline-flex items-center gap-2"
                >
                  <Plus className="w-4 h-4" />
                  Connect email account
                </button>
              </div>
            </div>
          ) : (
            <div className="flex-1 flex min-w-0 min-h-0">
              <div
                className={`${
                  selectedUid !== null ? "hidden md:flex" : "flex"
                } w-full md:w-auto h-full`}
              >
                <MessageList
                  folderName={activeFolderName}
                  messages={messages}
                  selectedUid={selectedUid}
                  loading={messagesLoading}
                  error={messagesError}
                  searchQuery={searchQuery}
                  unreadOnly={unreadOnly}
                  page={page}
                  pageSize={pageSize}
                  total={totalMessages}
                  hasMore={hasMore}
                  exporting={exportingMbox}
                  onSearchChange={setSearchQuery}
                  onSearchSubmit={() => {
                    if (activeMailboxId) {
                      void loadMessages(activeMailboxId, activeFolderPath, {
                        page: 1,
                        search: searchQuery,
                      });
                    }
                  }}
                  onToggleUnreadOnly={() => {
                    const next = !unreadOnly;
                    setUnreadOnly(next);
                    if (activeMailboxId) {
                      void loadMessages(activeMailboxId, activeFolderPath, {
                        page: 1,
                        unread: next,
                      });
                    }
                  }}
                  onRefresh={() => {
                    if (activeMailboxId) {
                      void loadFolders(activeMailboxId, true);
                      void loadMessages(activeMailboxId, activeFolderPath, {
                        page,
                      });
                    }
                  }}
                  onExportMbox={() => {
                    void handleExportMbox();
                  }}
                  onSelectMessage={handleSelectMessage}
                  onToggleStar={handleToggleStar}
                  onPageChange={(nextPage) => {
                    if (activeMailboxId) {
                      void loadMessages(activeMailboxId, activeFolderPath, {
                        page: nextPage,
                      });
                    }
                  }}
                />
              </div>

              <div
                className={`${
                  selectedUid === null ? "hidden md:flex" : "flex"
                } flex-1 min-w-0 h-full`}
              >
                <ReadingPane
                  accountId={activeMailboxId || ""}
                  folderPath={activeFolderPath}
                  folders={folders}
                  message={selectedMessage}
                  loading={detailLoading}
                  onBackMobile={() => {
                    setSelectedUid(null);
                    setSelectedMessage(null);
                  }}
                  onReply={handleReplyCompose}
                  onFlagAction={handleFlagAction}
                  onMove={handleMove}
                  onArchive={handleArchive}
                  onDelete={handleDelete}
                />
              </div>
            </div>
          )}
        </main>
      </div>

      {/* Modals */}
      {composeState && (
        <ComposeModal
          mailboxes={mailboxes}
          signatures={signatures}
          preferences={preferences}
          initial={composeState}
          maxAttachmentSizeMb={entitlement?.maxAttachmentSizeMb || 15}
          onClose={() => setComposeState(null)}
          onSent={(accountId) => {
            setComposeState(null);
            showToast("Email sent successfully.");
            if (activeMailboxId === accountId && activeView === "mail") {
              void loadMessages(accountId, activeFolderPath, { page: 1 });
            }
          }}
          onDraftSaved={(draft) => {
            setDrafts((prev) => {
              const filtered = prev.filter((d) => d.id !== draft.id);
              return [draft, ...filtered];
            });
          }}
          onDraftDeleted={(id) =>
            setDrafts((prev) => prev.filter((d) => d.id !== id))
          }
        />
      )}

      {connectOpen && sessionScope === "user" && (
        <ConnectAccountModal
          onClose={() => setConnectOpen(false)}
          onConnected={(payload) => {
            setConnectOpen(false);
            setMailboxes((prev) => [...prev, payload.mailbox]);
            setEntitlement(payload.entitlement);
            setUsage(payload.usage);
            setActiveMailboxId(payload.mailbox.id);
            setFolders(payload.folders);
            setActiveView("mail");
            showToast(`Connected ${payload.mailbox.emailAddress}.`);
          }}
        />
      )}

      {/* Subtle Toast */}
      {toast && (
        <div
          role="status"
          className="fixed bottom-5 right-5 z-50 px-4 py-2.5 bg-slate-900 text-white text-xs font-medium rounded-lg shadow-lg"
        >
          {toast}
        </div>
      )}
      <OfflineIndicator />
    </div>
  );
}
