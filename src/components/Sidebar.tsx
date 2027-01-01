import React, { useState } from "react";
import {
  Archive,
  ChevronDown,
  CreditCard,
  FileEdit,
  FileSignature,
  Folder,
  Inbox,
  LogOut,
  Mail,
  PenSquare,
  Plus,
  Send,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Trash2,
  UserCircle,
  Users,
  X,
} from "lucide-react";
import type {
  FolderRole,
  PublicEmailAccount,
  PublicFolder,
  PublicTenant,
  PublicUsage,
  PublicUser,
  SessionScope,
} from "../shared/types";
import { resolveApiUrl } from "../lib/api";
import { Avatar } from "./Avatar";
import { NotificationsBell } from "./NotificationsBell";
import { PWAInstallButton } from "./PWAInstallButton";

export type AppView =
  | "mail"
  | "drafts"
  | "settings"
  | "contacts"
  | "signatures"
  | "profile"
  | "preferences"
  | "security"
  | "team"
  | "plans";

interface SidebarProps {
  tenant: PublicTenant;
  user: PublicUser;
  sessionScope: SessionScope;
  mailboxes: PublicEmailAccount[];
  activeMailboxId: string | null;
  folders: PublicFolder[];
  activeFolderPath: string;
  activeView: AppView;
  draftsCount: number;
  usage: PublicUsage | null;
  mobileOpen: boolean;
  onCloseMobile: () => void;
  onSelectMailbox: (accountId: string) => void;
  onSelectFolder: (path: string) => void;
  onSelectView: (view: AppView) => void;
  onOpenCompose: () => void;
  onOpenConnect: () => void;
  onOpenSettings: () => void;
  onOpenDrafts: () => void;
  onLogout: () => void;
}

function getFolderIcon(role: FolderRole) {
  switch (role) {
    case "inbox":
      return Inbox;
    case "sent":
      return Send;
    case "drafts":
      return FileEdit;
    case "archive":
      return Archive;
    case "spam":
      return ShieldAlert;
    case "trash":
      return Trash2;
    default:
      return Folder;
  }
}

export function Sidebar({
  tenant,
  user,
  sessionScope,
  mailboxes,
  activeMailboxId,
  folders,
  activeFolderPath,
  activeView,
  draftsCount,
  usage,
  mobileOpen,
  onCloseMobile,
  onSelectMailbox,
  onSelectFolder,
  onSelectView,
  onOpenCompose,
  onOpenConnect,
  onOpenSettings,
  onOpenDrafts,
  onLogout,
}: SidebarProps) {
  const isMailboxSession = sessionScope === "mailbox";
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const activeMailbox =
    mailboxes.find((m) => m.id === activeMailboxId) || null;

  const systemRoles: FolderRole[] = [
    "inbox",
    "sent",
    "archive",
    "spam",
    "trash",
  ];
  const systemFolders = systemRoles
    .map((role) => folders.find((f) => f.role === role))
    .filter((f): f is PublicFolder => Boolean(f));

  const customFolders = folders.filter(
    (f) => f.role === "custom" && !systemFolders.some((s) => s.path === f.path)
  );

  const fallbackFolders: PublicFolder[] =
    folders.length === 0 && activeMailbox
      ? [
          {
            path: "INBOX",
            name: "Inbox",
            role: "inbox",
            delimiter: "/",
            totalCount: 0,
            unseenCount: 0,
          },
        ]
      : [];

  const renderedSystemFolders =
    systemFolders.length > 0 ? systemFolders : fallbackFolders;

  const content = (
    <div className="h-full flex flex-col bg-white dark:bg-slate-900 border-r border-slate-200 dark:border-slate-800 w-64 shrink-0">
      {/* Brand & mobile close */}
      <div className="h-14 px-4 flex items-center justify-between border-b border-slate-200 dark:border-slate-800 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-7 h-7 rounded-md bg-blue-700 flex items-center justify-center shrink-0">
            <Mail className="w-4 h-4 text-white" />
          </div>
          <span className="font-display text-base font-semibold text-slate-900 dark:text-slate-100 truncate">
            MailHarbor
          </span>
        </div>
        <div className="flex items-center gap-1">
          {!isMailboxSession && <NotificationsBell />}
          <button
            type="button"
            onClick={onCloseMobile}
            aria-label="Close navigation"
            className="lg:hidden p-1.5 rounded-md text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Connected Mailbox Switcher (Admin) or Fixed Mailbox Card (Direct Login) */}
      <div className="p-3 border-b border-slate-200 relative">
        {isMailboxSession ? (
          <div className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg bg-slate-50 border border-slate-200 text-left">
            <Avatar
              name={activeMailbox?.displayName || user.fullName}
              email={activeMailbox?.emailAddress || user.email}
              avatarUrl={activeMailbox?.avatarUrl}
              size="sm"
            />
            <div className="min-w-0">
              <p className="text-xs font-semibold text-slate-900 truncate">
                {activeMailbox ? activeMailbox.displayName : user.fullName}
              </p>
              <p className="text-xs text-slate-500 truncate">
                {activeMailbox ? activeMailbox.emailAddress : user.email}
              </p>
            </div>
          </div>
        ) : (
          <>
            <button
              type="button"
              onClick={() => setSwitcherOpen((v) => !v)}
              className="w-full flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-slate-50 hover:bg-slate-100 border border-slate-200 transition-colors text-left"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                {activeMailbox && (
                  <Avatar
                    name={activeMailbox.displayName}
                    email={activeMailbox.emailAddress}
                    avatarUrl={activeMailbox.avatarUrl}
                    size="sm"
                  />
                )}
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-slate-900 truncate">
                    {activeMailbox
                      ? activeMailbox.displayName
                      : "No mailbox connected"}
                  </p>
                  <p className="text-xs text-slate-500 truncate">
                    {activeMailbox
                      ? activeMailbox.emailAddress
                      : "Connect an email account"}
                  </p>
                </div>
              </div>
              <ChevronDown className="w-4 h-4 text-slate-500 shrink-0" />
            </button>

            {switcherOpen && (
              <div className="absolute left-3 right-3 top-[calc(100%-4px)] z-30 bg-white border border-slate-200 rounded-lg shadow-lg py-1.5">
                {mailboxes.length === 0 ? (
                  <p className="px-3 py-2 text-xs text-slate-500">
                    No connected accounts yet.
                  </p>
                ) : (
                  mailboxes.map((mb) => (
                    <button
                      key={mb.id}
                      type="button"
                      onClick={() => {
                        onSelectMailbox(mb.id);
                        setSwitcherOpen(false);
                        onCloseMobile();
                      }}
                      className={`w-full px-3 py-2 text-left hover:bg-slate-50 flex items-center justify-between gap-2 ${
                        mb.id === activeMailboxId ? "bg-blue-50/70" : ""
                      }`}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <Avatar
                          name={mb.displayName}
                          email={mb.emailAddress}
                          avatarUrl={mb.avatarUrl}
                          size="xs"
                        />
                        <div className="min-w-0">
                          <p className="text-xs font-medium text-slate-900 truncate">
                            {mb.displayName}
                          </p>
                          <p className="text-[11px] text-slate-500 truncate">
                            {mb.emailAddress}
                          </p>
                        </div>
                      </div>
                      {mb.isPrimary && (
                        <span className="text-[11px] text-slate-400 shrink-0">
                          Primary
                        </span>
                      )}
                    </button>
                  ))
                )}
                <div className="border-t border-slate-100 mt-1 pt-1">
                  <button
                    type="button"
                    onClick={() => {
                      setSwitcherOpen(false);
                      onOpenConnect();
                    }}
                    className="w-full px-3 py-2 text-left text-xs font-medium text-blue-700 hover:bg-blue-50 flex items-center gap-2"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    Connect email account
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {/* Compose Button */}
      <div className="p-3">
        <button
          type="button"
          onClick={() => {
            onOpenCompose();
            onCloseMobile();
          }}
          disabled={mailboxes.length === 0}
          className="w-full py-2.5 px-4 rounded-lg bg-blue-700 hover:bg-blue-800 disabled:bg-slate-200 disabled:text-slate-500 text-white text-sm font-medium transition-colors flex items-center justify-center gap-2 whitespace-nowrap"
        >
          <PenSquare className="w-4 h-4" />
          Compose
        </button>
      </div>

      {/* Folders Navigation */}
      <nav className="flex-1 overflow-y-auto px-2 pb-4 space-y-0.5">
        {renderedSystemFolders.map((folder) => {
          const Icon = getFolderIcon(folder.role);
          const isActive =
            activeView === "mail" && activeFolderPath === folder.path;
          return (
            <button
              key={folder.path}
              type="button"
              onClick={() => {
                onSelectFolder(folder.path);
                onCloseMobile();
              }}
              className={`w-full px-3 py-2 rounded-lg text-sm flex items-center justify-between gap-2 transition-colors ${
                isActive
                  ? "bg-blue-50 text-blue-800 font-medium"
                  : "text-slate-700 hover:bg-slate-100"
              }`}
            >
              <span className="flex items-center gap-2.5 min-w-0">
                <Icon className="w-4 h-4 shrink-0" />
                <span className="truncate">{folder.name}</span>
              </span>
              {folder.unseenCount > 0 && (
                <span className="text-xs font-mono tabular-nums text-blue-700 font-semibold">
                  {folder.unseenCount}
                </span>
              )}
            </button>
          );
        })}

        {/* Local Drafts View */}
        <button
          type="button"
          onClick={() => {
            onOpenDrafts();
            onCloseMobile();
          }}
          className={`w-full px-3 py-2 rounded-lg text-sm flex items-center justify-between gap-2 transition-colors ${
            activeView === "drafts"
              ? "bg-blue-50 text-blue-800 font-medium"
              : "text-slate-700 hover:bg-slate-100"
          }`}
        >
          <span className="flex items-center gap-2.5 min-w-0">
            <FileEdit className="w-4 h-4 shrink-0" />
            <span className="truncate">Drafts</span>
          </span>
          {draftsCount > 0 && (
            <span className="text-xs font-mono tabular-nums text-slate-500">
              {draftsCount}
            </span>
          )}
        </button>

        {customFolders.length > 0 && (
          <div className="pt-4 mt-2 border-t border-slate-100">
            <p className="px-3 pb-1.5 text-xs font-medium text-slate-400">
              Custom folders
            </p>
            {customFolders.map((folder) => {
              const isActive =
                activeView === "mail" && activeFolderPath === folder.path;
              return (
                <button
                  key={folder.path}
                  type="button"
                  onClick={() => {
                    onSelectFolder(folder.path);
                    onCloseMobile();
                  }}
                  className={`w-full px-3 py-1.5 rounded-lg text-sm flex items-center justify-between gap-2 transition-colors ${
                    isActive
                      ? "bg-blue-50 text-blue-800 font-medium"
                      : "text-slate-600 hover:bg-slate-100"
                  }`}
                >
                  <span className="flex items-center gap-2.5 min-w-0">
                    <Folder className="w-4 h-4 shrink-0 text-slate-400" />
                    <span className="truncate">{folder.name}</span>
                  </span>
                  {folder.unseenCount > 0 && (
                    <span className="text-xs font-mono tabular-nums text-slate-500">
                      {folder.unseenCount}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </nav>

      {/* Footer Actions & Workspace Info */}
      <div className="border-t border-slate-200 dark:border-slate-800 p-2 space-y-0.5 shrink-0">
        {!isMailboxSession && (
          <>
            {(
              [
                ["contacts", "Contacts", Users],
                ["signatures", "Signatures", FileSignature],
                ["team", "Team", ShieldCheck],
                ["plans", "Plans", CreditCard],
                ["profile", "My Profile", UserCircle],
                ["preferences", "Preferences", Sliders],
                ["security", "Security & 2FA", ShieldAlert],
              ] as [AppView, string, typeof Users][]
            ).map(([view, label, Icon]) => (
              <button
                key={view}
                type="button"
                onClick={() => {
                  onSelectView(view);
                  onCloseMobile();
                }}
                className={`w-full px-3 py-1.5 rounded-lg text-xs flex items-center gap-2.5 transition-colors ${
                  activeView === view
                    ? "bg-blue-50 dark:bg-blue-950/50 text-blue-800 dark:text-blue-300 font-medium"
                    : "text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
                }`}
              >
                <Icon className="w-3.5 h-3.5 shrink-0" />
                {label}
              </button>
            ))}
          </>
        )}
        {!isMailboxSession && usage && (
          <div className="px-3 pt-1.5 pb-1 flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
            <span>Mailboxes</span>
            <span className="font-mono tabular-nums text-slate-700 dark:text-slate-200">
              {usage.mailboxesCount} / {usage.maxMailboxes}
            </span>
          </div>
        )}
        <PWAInstallButton variant="sidebar" />
        <button
          type="button"
          onClick={() => {
            onOpenSettings();
            onCloseMobile();
          }}
          className={`w-full px-3 py-1.5 rounded-lg text-xs flex items-center gap-2.5 transition-colors ${
            activeView === "settings"
              ? "bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-slate-100 font-medium"
              : "text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
          }`}
        >
          <Settings className="w-3.5 h-3.5 shrink-0" />
          {isMailboxSession ? "Profile & avatar" : "Mail Accounts"}
        </button>
        <div className="px-2 pt-2 pb-1 flex items-center justify-between gap-2 border-t border-slate-100 dark:border-slate-800">
          <div className="flex items-center gap-2 min-w-0">
            <Avatar
              name={user.fullName}
              email={user.email}
              avatarUrl={
                user.profileAvatarUrl ? resolveApiUrl(user.profileAvatarUrl) : null
              }
              size="xs"
            />
            <div className="min-w-0">
              <p className="text-xs font-medium text-slate-900 dark:text-slate-100 truncate">
                {user.fullName}
              </p>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                {tenant.name}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onLogout}
            title="Sign out"
            aria-label="Sign out"
            className="p-1.5 rounded-md text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 shrink-0"
          >
            <LogOut className="w-4 h-4" />
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <>
      <aside className="hidden lg:block h-full">{content}</aside>
      {mobileOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-slate-900/40"
            onClick={onCloseMobile}
            aria-hidden="true"
          />
          <div className="relative z-10 h-full">{content}</div>
        </div>
      )}
    </>
  );
}
