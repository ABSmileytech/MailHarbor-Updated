import React, { useEffect, useState } from "react";
import {
  ArrowDownRight,
  ArrowUpRight,
  Check,
  Copy,
  ExternalLink,
  KeyRound,
  RefreshCw,
} from "lucide-react";
import { apiRequest, ApiError } from "../lib/api";
import type {
  IndependentSyncResult,
  PlanCatalogEntry,
  PublicEntitlement,
  PublicTenant,
  PublicTenantLicence,
  PublicUsage,
  TenantRole,
} from "../shared/types";

interface PlansViewProps {
  tenant?: PublicTenant | null;
  currentRole: TenantRole;
  entitlement: PublicEntitlement | null;
  usage: PublicUsage | null;
  onEntitlementUpdated?: (payload: {
    entitlement: PublicEntitlement;
    usage: PublicUsage;
    externalTenantId?: string | null;
  }) => void;
  onNotify: (msg: string) => void;
}

interface PlansApiResponse {
  plans: PlanCatalogEntry[];
  source: "mailcore" | "catalog";
  lastSyncedAt: string | null;
  mailcorePullConfigured: boolean;
  mailcoreConfigStatus?: { hasBaseUrl: boolean; hasPrivateKey: boolean };
  syncError: string | null;
}

export function PlansView({
  tenant,
  currentRole,
  entitlement,
  usage,
  onEntitlementUpdated,
  onNotify,
}: PlansViewProps) {
  const isAdmin = currentRole === "owner" || currentRole === "admin";

  const [plans, setPlans] = useState<PlanCatalogEntry[]>([]);
  const [planSource, setPlanSource] = useState<"mailcore" | "catalog">("catalog");
  const [plansLastSyncedAt, setPlansLastSyncedAt] = useState<string | null>(null);
  const [mailcorePullConfigured, setMailcorePullConfigured] = useState(false);
  const [mailcoreConfigStatus, setMailcoreConfigStatus] = useState<{
    hasBaseUrl: boolean;
    hasPrivateKey: boolean;
  } | null>(null);
  const [plansLoaded, setPlansLoaded] = useState(false);
  const [planSyncError, setPlanSyncError] = useState<string | null>(null);
  const [plansSyncing, setPlansSyncing] = useState(false);
  const [loading, setLoading] = useState(true);

  const [confirmTarget, setConfirmTarget] = useState<{
    plan: PlanCatalogEntry;
    action: "upgrade" | "downgrade";
  } | null>(null);
  const [changeBusy, setChangeBusy] = useState(false);
  const [changeError, setChangeError] = useState<string | null>(null);
  const [changeNotice, setChangeNotice] = useState<{
    message: string;
    checkoutUrl?: string | null;
  } | null>(null);

  const [licenceInfo, setLicenceInfo] = useState<{
    internalTenantId: string;
    externalTenantId: string | null;
    canonicalTenantId: string;
    tenantStatus: string;
    licence: PublicTenantLicence | null;
    mailcorePullConfigured: boolean;
  } | null>(null);
  const [licenceKeyInput, setLicenceKeyInput] = useState("");
  const [licenceBusy, setLicenceBusy] = useState(false);
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncResult, setSyncResult] = useState<IndependentSyncResult | null>(null);
  const [licenceError, setLicenceError] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      const plansRes = await apiRequest<PlansApiResponse>("/api/workspace/plans");
      setPlans(plansRes.plans);
      setPlanSource(plansRes.source);
      setPlansLastSyncedAt(plansRes.lastSyncedAt);
      setMailcorePullConfigured(plansRes.mailcorePullConfigured);
      setMailcoreConfigStatus(plansRes.mailcoreConfigStatus ?? null);
      setPlansLoaded(true);
      setPlanSyncError(plansRes.syncError);

      if (isAdmin) {
        const lRes = await apiRequest<{
          internalTenantId: string;
          externalTenantId: string | null;
          canonicalTenantId: string;
          tenantStatus: string;
          licence: PublicTenantLicence | null;
          entitlement: PublicEntitlement;
          usage: PublicUsage;
          mailcorePullConfigured: boolean;
        }>("/api/workspace/licence");
        setLicenceInfo({
          internalTenantId: lRes.internalTenantId,
          externalTenantId: lRes.externalTenantId,
          canonicalTenantId: lRes.canonicalTenantId,
          tenantStatus: lRes.tenantStatus,
          licence: lRes.licence,
          mailcorePullConfigured: lRes.mailcorePullConfigured,
        });
      }
    } catch (err) {
      setPlanSyncError(
        err instanceof ApiError ? err.message : "Could not load subscription plans."
      );
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAdmin]);

  const handleSyncPlans = async () => {
    setPlansSyncing(true);
    setPlanSyncError(null);
    setChangeError(null);
    try {
      const res = await apiRequest<PlansApiResponse & { ok: boolean }>(
        "/api/workspace/plans/sync",
        { method: "POST" }
      );
      setPlans(res.plans);
      setPlanSource(res.source);
      setPlansLastSyncedAt(res.lastSyncedAt);
      setMailcorePullConfigured(res.mailcorePullConfigured);
      setMailcoreConfigStatus(res.mailcoreConfigStatus ?? null);
      setPlansLoaded(true);
      setPlanSyncError(res.syncError);
      if (res.ok) {
        onNotify(
          res.source === "mailcore"
            ? "Plans synced from Mailcore."
            : "Plans refreshed from default catalog."
        );
      } else {
        onNotify("Could not reach Mailcore — showing cached plans.");
      }
    } catch (err) {
      setPlanSyncError(
        err instanceof ApiError ? err.message : "Could not sync plans from Mailcore."
      );
    } finally {
      setPlansSyncing(false);
    }
  };

  const handleConfirmPlanChange = async () => {
    if (!confirmTarget) return;
    setChangeBusy(true);
    setChangeError(null);
    setChangeNotice(null);
    try {
      const res = await apiRequest<{
        ok: boolean;
        applied: boolean;
        pending: boolean;
        action: "upgrade" | "downgrade";
        checkoutUrl?: string | null;
        message: string;
        licence?: PublicTenantLicence | null;
        entitlement?: PublicEntitlement;
        usage?: PublicUsage;
      }>("/api/workspace/plans/change", {
        method: "POST",
        body: JSON.stringify({ targetPlan: confirmTarget.plan.planType }),
      });

      if (res.applied && res.entitlement && res.usage) {
        onEntitlementUpdated?.({
          entitlement: res.entitlement,
          usage: res.usage,
        });
        if (res.licence !== undefined) {
          setLicenceInfo((prev) =>
            prev ? { ...prev, licence: res.licence ?? null } : prev
          );
        }
        onNotify(res.message);
      } else {
        setChangeNotice({
          message: res.message,
          checkoutUrl: res.checkoutUrl ?? null,
        });
        onNotify(res.message);
      }
      setConfirmTarget(null);
    } catch (err) {
      setChangeError(
        err instanceof ApiError
          ? err.message
          : "Could not process plan change request."
      );
      setConfirmTarget(null);
    } finally {
      setChangeBusy(false);
    }
  };

  const handleActivateLicence = async (e: React.FormEvent) => {
    e.preventDefault();
    setLicenceBusy(true);
    setLicenceError(null);
    try {
      const res = await apiRequest<{
        ok: boolean;
        externalTenantId: string | null;
        canonicalTenantId: string;
        licence: PublicTenantLicence | null;
        entitlement: PublicEntitlement;
        usage: PublicUsage;
      }>("/api/workspace/licence/activate", {
        method: "POST",
        body: JSON.stringify({ licenceKey: licenceKeyInput.trim().toUpperCase() }),
      });
      setLicenceKeyInput("");
      setLicenceInfo((prev) =>
        prev
          ? {
              ...prev,
              externalTenantId: res.externalTenantId,
              canonicalTenantId: res.canonicalTenantId,
              licence: res.licence,
            }
          : prev
      );
      onEntitlementUpdated?.({
        entitlement: res.entitlement,
        usage: res.usage,
        externalTenantId: res.externalTenantId,
      });
      onNotify(`Licence activated (${res.entitlement.planType} plan).`);
      await load();
    } catch (err) {
      setLicenceError(
        err instanceof ApiError
          ? err.message
          : "Could not validate or activate this licence key."
      );
    } finally {
      setLicenceBusy(false);
    }
  };

  const handleManualSync = async () => {
    setSyncBusy(true);
    setLicenceError(null);
    try {
      const res = await apiRequest<
        IndependentSyncResult & {
          licence: PublicTenantLicence | null;
          entitlement: PublicEntitlement;
          usage: PublicUsage;
        }
      >("/api/workspace/licence/sync", { method: "POST" });
      setSyncResult({
        tenantSync: res.tenantSync,
        licenceSync: res.licenceSync,
        mailcorePullConfigured: res.mailcorePullConfigured,
      });
      setLicenceInfo((prev) =>
        prev
          ? {
              ...prev,
              externalTenantId: res.tenantSync.externalTenantId,
              canonicalTenantId: res.tenantSync.canonicalTenantId,
              tenantStatus: res.tenantSync.status,
              licence: res.licence,
            }
          : prev
      );
      onEntitlementUpdated?.({
        entitlement: res.entitlement,
        usage: res.usage,
        externalTenantId: res.tenantSync.externalTenantId,
      });
      onNotify(
        res.tenantSync.ok && res.licenceSync.ok
          ? "Tenant and licence synchronized."
          : "Sync completed with warnings — review status below."
      );
    } catch (err) {
      setLicenceError(
        err instanceof ApiError ? err.message : "Could not sync tenant and licence."
      );
    } finally {
      setSyncBusy(false);
    }
  };

  const currentPlanCode = (entitlement?.planType || "free").toLowerCase();
  const currentPlanIndex = plans.findIndex(
    (p) => p.planType.toLowerCase() === currentPlanCode
  );

  return (
    <div className="flex-1 overflow-y-auto bg-slate-50 dark:bg-slate-950 p-6 lg:p-8">
      <div className="max-w-5xl mx-auto space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="font-display text-xl font-semibold text-slate-900 dark:text-slate-100">
              Plans &amp; Billing
            </h1>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              Synced from {planSource === "mailcore" ? "Mailcore" : "default plan catalog"}
              {plansLastSyncedAt
                ? ` · Last updated ${new Date(plansLastSyncedAt).toLocaleString()}`
                : ""}
            </p>
          </div>
          {isAdmin && (
            <button
              type="button"
              onClick={handleSyncPlans}
              disabled={plansSyncing}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${plansSyncing ? "animate-spin" : ""}`} />
              {plansSyncing ? "Syncing..." : "Sync plans"}
            </button>
          )}
        </div>

        {/* Current Plan Summary */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 flex flex-wrap items-center justify-between gap-4">
          <div>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Current Plan
            </p>
            <p className="font-display text-lg font-semibold text-slate-900 dark:text-slate-100 capitalize">
              {entitlement?.planType || "Free"}
            </p>
          </div>
          <div className="flex flex-wrap gap-6 text-xs">
            <div>
              <p className="text-slate-400">Status</p>
              <p
                className={`font-semibold capitalize ${
                  entitlement?.effectiveStatus === "revoked" ||
                  entitlement?.effectiveStatus === "expired"
                    ? "text-red-600 dark:text-red-400"
                    : entitlement?.effectiveStatus === "suspended"
                      ? "text-amber-600 dark:text-amber-400"
                      : "text-emerald-600 dark:text-emerald-400"
                }`}
              >
                {(entitlement?.effectiveStatus || "active").replace("_", " ")}
              </p>
            </div>
            <div>
              <p className="text-slate-400">Mailboxes</p>
              <p className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                {usage?.mailboxesCount ?? 0} / {usage?.maxMailboxes ?? 4}
              </p>
            </div>
            <div>
              <p className="text-slate-400">Team Users</p>
              <p className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                {usage?.usersCount ?? 1} / {usage?.maxUsers ?? 1}
              </p>
            </div>
          </div>
        </div>

        {planSyncError && (
          <div className="rounded-lg border border-amber-200 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/30 px-4 py-2.5 text-xs text-amber-800 dark:text-amber-200">
            {planSyncError}
          </div>
        )}

        {plansLoaded && !mailcorePullConfigured && isAdmin && !loading && (
          <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-4 py-3 text-xs text-slate-600 dark:text-slate-300 space-y-1">
            <p>
              Live Mailcore plan sync is not configured in this running server instance.
              {mailcoreConfigStatus && (
                <>
                  {" "}
                  Missing:{" "}
                  <span className="font-mono text-slate-800 dark:text-slate-100">
                    {[
                      !mailcoreConfigStatus.hasBaseUrl ? "MAILCORE_API_BASE_URL" : null,
                      !mailcoreConfigStatus.hasPrivateKey ? "MAILHARBOR_PRIVATE_KEY_PEM" : null,
                    ]
                      .filter(Boolean)
                      .join(", ")}
                  </span>
                  .
                </>
              )}
            </p>
            <p className="text-slate-500 dark:text-slate-400">
              If you already added{" "}
              <span className="font-mono text-slate-700 dark:text-slate-200">
                MAILCORE_API_BASE_URL
              </span>{" "}
              and{" "}
              <span className="font-mono text-slate-700 dark:text-slate-200">
                MAILHARBOR_PRIVATE_KEY_PEM
              </span>{" "}
              in your hosting environment, confirm they are enabled for the active environment (e.g. Production) and redeploy/restart the backend so the new variables take effect.
            </p>
          </div>
        )}

        {changeError && (
          <div className="rounded-lg border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 px-4 py-2.5 text-xs text-red-700 dark:text-red-300">
            {changeError}
          </div>
        )}

        {changeNotice && (
          <div className="rounded-lg border border-blue-200 dark:border-blue-900 bg-blue-50 dark:bg-blue-950/30 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs text-blue-900 dark:text-blue-200">
            <span>{changeNotice.message}</span>
            {changeNotice.checkoutUrl && (
              <a
                href={changeNotice.checkoutUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-blue-700 hover:bg-blue-800 text-white font-medium shrink-0"
              >
                Continue to billing
                <ExternalLink className="w-3.5 h-3.5" />
              </a>
            )}
          </div>
        )}

        {/* Inline Plan Change Confirmation */}
        {confirmTarget && (
          <div className="rounded-xl border border-blue-200 dark:border-blue-900 bg-white dark:bg-slate-900 p-5 shadow-sm space-y-3">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100 capitalize">
              Confirm {confirmTarget.action} to {confirmTarget.plan.name}
            </h2>
            <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
              Moving from{" "}
              <span className="font-semibold capitalize">
                {entitlement?.planType || "free"}
              </span>{" "}
              to{" "}
              <span className="font-semibold">{confirmTarget.plan.name}</span> (
              {confirmTarget.plan.priceLabel} ·{" "}
              {confirmTarget.plan.maxMailboxes === null
                ? "Unlimited mailboxes"
                : `Up to ${confirmTarget.plan.maxMailboxes} mailboxes`}{" "}
              ·{" "}
              {confirmTarget.plan.maxUsers === null
                ? "Unlimited users"
                : `${confirmTarget.plan.maxUsers} user${confirmTarget.plan.maxUsers === 1 ? "" : "s"}`}
              ).
              {confirmTarget.action === "downgrade"
                ? " Your existing emails, contacts, and mailboxes remain preserved."
                : ""}
            </p>
            <div className="flex items-center gap-2 pt-1">
              <button
                type="button"
                disabled={changeBusy}
                onClick={handleConfirmPlanChange}
                className={`px-4 py-2 rounded-lg text-xs font-medium text-white disabled:opacity-50 ${
                  confirmTarget.action === "upgrade"
                    ? "bg-blue-700 hover:bg-blue-800"
                    : "bg-slate-800 hover:bg-slate-900 dark:bg-slate-700 dark:hover:bg-slate-600"
                }`}
              >
                {changeBusy
                  ? "Submitting..."
                  : confirmTarget.action === "upgrade"
                    ? `Confirm upgrade`
                    : `Confirm downgrade`}
              </button>
              <button
                type="button"
                disabled={changeBusy}
                onClick={() => setConfirmTarget(null)}
                className="px-3.5 py-2 rounded-lg border border-slate-300 dark:border-slate-700 text-xs text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {/* Plans Matrix */}
        {loading ? (
          <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {[1, 2, 3].map((i) => (
              <div
                key={i}
                className="h-56 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 animate-pulse"
              />
            ))}
          </div>
        ) : (
          <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {plans.map((p, idx) => {
              const isCurrent = p.planType.toLowerCase() === currentPlanCode;
              const action: "upgrade" | "downgrade" | null = isCurrent
                ? null
                : currentPlanIndex === -1 || idx > currentPlanIndex
                  ? "upgrade"
                  : "downgrade";

              return (
                <div
                  key={p.planType}
                  className={`rounded-xl border p-5 bg-white dark:bg-slate-900 flex flex-col justify-between gap-4 ${
                    isCurrent
                      ? "border-blue-600 ring-1 ring-blue-600/20"
                      : "border-slate-200 dark:border-slate-800"
                  }`}
                >
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                        {p.name}
                      </h3>
                      {isCurrent && (
                        <span className="text-[11px] font-semibold text-blue-700 dark:text-blue-400">
                          Current plan
                        </span>
                      )}
                    </div>
                    <p className="text-lg font-bold font-mono text-slate-900 dark:text-slate-100 mt-1">
                      {p.priceLabel}
                    </p>
                    {p.description && (
                      <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                        {p.description}
                      </p>
                    )}
                    <ul className="mt-3 space-y-1.5 text-xs text-slate-600 dark:text-slate-300">
                      {p.highlights.map((h) => (
                        <li key={h} className="flex items-start gap-1.5">
                          <Check className="w-3.5 h-3.5 text-emerald-600 mt-0.5 shrink-0" />
                          <span>{h}</span>
                        </li>
                      ))}
                    </ul>
                  </div>

                  {action && (
                    <div className="pt-2 border-t border-slate-100 dark:border-slate-800">
                      {isAdmin ? (
                        <button
                          type="button"
                          disabled={changeBusy}
                          onClick={() => {
                            setChangeError(null);
                            setChangeNotice(null);
                            setConfirmTarget({ plan: p, action });
                          }}
                          className={`w-full py-2 px-3 rounded-lg text-xs font-medium inline-flex items-center justify-center gap-1.5 transition-colors disabled:opacity-50 ${
                            action === "upgrade"
                              ? "bg-blue-700 hover:bg-blue-800 text-white"
                              : "border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
                          }`}
                        >
                          {action === "upgrade" ? (
                            <ArrowUpRight className="w-3.5 h-3.5" />
                          ) : (
                            <ArrowDownRight className="w-3.5 h-3.5" />
                          )}
                          {action === "upgrade" ? "Upgrade" : "Downgrade"}
                        </button>
                      ) : (
                        <p className="text-[11px] text-slate-400 text-center">
                          Managed by workspace admin
                        </p>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* Licence Key Activation & Independent Sync Status (Owner/Admin) */}
        {isAdmin && (
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <KeyRound className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Workspace Licence &amp; Sync
                </h2>
              </div>
              <button
                type="button"
                onClick={handleManualSync}
                disabled={syncBusy}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${syncBusy ? "animate-spin" : ""}`} />
                {syncBusy ? "Syncing..." : "Sync Tenant & Licence"}
              </button>
            </div>

            {licenceError && (
              <div className="rounded-lg border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 px-3 py-2 text-xs text-red-700 dark:text-red-300">
                {licenceError}
              </div>
            )}

            <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4 text-xs">
              <div className="rounded-lg border border-slate-100 dark:border-slate-800 p-3 space-y-1">
                <p className="text-slate-400">Canonical Tenant ID</p>
                <div className="flex items-center gap-1.5">
                  <span className="font-mono text-slate-900 dark:text-slate-100 truncate">
                    {licenceInfo?.canonicalTenantId ||
                      tenant?.externalTenantId ||
                      tenant?.id ||
                      "—"}
                  </span>
                  {(licenceInfo?.canonicalTenantId || tenant?.id) && (
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard.writeText(
                          licenceInfo?.canonicalTenantId ||
                            tenant?.externalTenantId ||
                            tenant?.id ||
                            ""
                        );
                        onNotify("Tenant ID copied.");
                      }}
                      className="text-slate-400 hover:text-blue-600 shrink-0"
                      aria-label="Copy Tenant ID"
                    >
                      <Copy className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
                <p className="text-[11px] text-slate-500">
                  {licenceInfo?.externalTenantId || tenant?.externalTenantId
                    ? "Linked to Mailcore"
                    : "Not yet linked to a Mailcore Tenant ID"}
                </p>
              </div>

              <div className="rounded-lg border border-slate-100 dark:border-slate-800 p-3 space-y-1">
                <p className="text-slate-400">Assigned Licence Key</p>
                <p className="font-mono font-semibold text-slate-900 dark:text-slate-100 truncate">
                  {licenceInfo?.licence?.licenceKey ||
                    entitlement?.licenceKey ||
                    "None assigned"}
                </p>
                <p className="text-[11px] text-slate-500 capitalize">
                  Status:{" "}
                  <span
                    className={
                      entitlement?.effectiveStatus === "revoked" ||
                      entitlement?.effectiveStatus === "expired"
                        ? "font-semibold text-red-600 dark:text-red-400"
                        : entitlement?.effectiveStatus === "suspended"
                          ? "font-semibold text-amber-600 dark:text-amber-400"
                          : "font-semibold text-emerald-600 dark:text-emerald-400"
                    }
                  >
                    {(entitlement?.effectiveStatus || "active").replace("_", " ")}
                  </span>
                  {entitlement?.sourceVersion ? ` · v${entitlement.sourceVersion}` : ""}
                </p>
              </div>

              <div className="rounded-lg border border-slate-100 dark:border-slate-800 p-3 space-y-1">
                <p className="text-slate-400">Last Synced</p>
                <p className="font-mono text-slate-900 dark:text-slate-100">
                  {entitlement?.lastSyncedAt
                    ? new Date(entitlement.lastSyncedAt).toLocaleString()
                    : "Never synced"}
                </p>
                <p className="text-[11px] text-slate-500 truncate">
                  {entitlement?.expiresAt
                    ? `Expires ${new Date(entitlement.expiresAt).toLocaleDateString()}`
                    : "No expiry set"}
                </p>
              </div>
            </div>

            {entitlement?.revocationReason && (
              <div className="rounded-lg border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/30 px-3 py-2 text-xs text-red-700 dark:text-red-300">
                Revocation reason: {entitlement.revocationReason}
              </div>
            )}

            {syncResult && (
              <div className="grid sm:grid-cols-2 gap-3 text-xs">
                <div
                  className={`rounded-lg border px-3 py-2.5 ${
                    syncResult.tenantSync.ok
                      ? "border-emerald-200 dark:border-emerald-900 bg-emerald-50/70 dark:bg-emerald-950/30"
                      : "border-red-200 dark:border-red-900 bg-red-50/70 dark:bg-red-950/30"
                  }`}
                >
                  <p className="font-semibold text-slate-900 dark:text-slate-100">
                    Tenant Sync: {syncResult.tenantSync.ok ? "OK" : "Failed"} (
                    {syncResult.tenantSync.status})
                  </p>
                  {syncResult.tenantSync.error && (
                    <p className="text-slate-600 dark:text-slate-300 mt-0.5">
                      {syncResult.tenantSync.error}
                    </p>
                  )}
                </div>
                <div
                  className={`rounded-lg border px-3 py-2.5 ${
                    syncResult.licenceSync.ok
                      ? "border-emerald-200 dark:border-emerald-900 bg-emerald-50/70 dark:bg-emerald-950/30"
                      : "border-amber-200 dark:border-amber-900 bg-amber-50/70 dark:bg-amber-950/30"
                  }`}
                >
                  <p className="font-semibold text-slate-900 dark:text-slate-100">
                    Licence Sync: {syncResult.licenceSync.ok ? "OK" : "Needs attention"} (
                    {syncResult.licenceSync.status})
                  </p>
                  {syncResult.licenceSync.error && (
                    <p className="text-slate-600 dark:text-slate-300 mt-0.5">
                      {syncResult.licenceSync.error}
                    </p>
                  )}
                </div>
              </div>
            )}

            <form
              onSubmit={handleActivateLicence}
              className="flex flex-col sm:flex-row gap-2.5 pt-2 border-t border-slate-100 dark:border-slate-800"
            >
              <input
                type="text"
                required
                placeholder="MC-XXXX-XXXX-XXXX-XXXX"
                value={licenceKeyInput}
                onChange={(e) => setLicenceKeyInput(e.target.value)}
                className="flex-1 px-3 py-2 text-sm font-mono uppercase rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
              />
              <button
                type="submit"
                disabled={licenceBusy || !licenceKeyInput.trim()}
                className="px-4 py-2 rounded-lg bg-blue-700 hover:bg-blue-800 disabled:bg-slate-300 dark:disabled:bg-slate-800 disabled:text-slate-500 text-white text-xs font-medium shrink-0"
              >
                {licenceBusy ? "Validating..." : "Activate Licence Key"}
              </button>
            </form>
            <p className="text-[11px] text-slate-500">
              Each licence key activates exactly one workspace. Assigning a licence
              to this tenant in Mailcore also updates it automatically.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
