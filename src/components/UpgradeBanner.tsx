import { Lock, Sparkles } from "lucide-react";

interface UpgradeBannerProps {
  title: string;
  description: string;
  requiredPlan?: string;
  currentPlan?: string;
  onViewPlans?: () => void;
}

export function UpgradeBanner({
  title,
  description,
  requiredPlan = "Starter",
  currentPlan = "free",
  onViewPlans,
}: UpgradeBannerProps) {
  return (
    <div className="rounded-xl border border-amber-200 dark:border-amber-800/70 bg-amber-50/80 dark:bg-amber-950/30 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
      <div className="flex items-start gap-3">
        <div className="w-8 h-8 rounded-lg bg-amber-100 dark:bg-amber-900/50 text-amber-700 dark:text-amber-300 flex items-center justify-center shrink-0">
          <Lock className="w-4 h-4" />
        </div>
        <div>
          <p className="text-sm font-semibold text-amber-950 dark:text-amber-100">
            {title}
          </p>
          <p className="text-xs text-amber-800 dark:text-amber-200/90 mt-0.5 leading-relaxed">
            {description} Available on the{" "}
            <span className="font-semibold">{requiredPlan}</span> plan or higher
            (current: <span className="capitalize font-medium">{currentPlan}</span>).
            Existing data is always preserved.
          </p>
        </div>
      </div>
      {onViewPlans && (
        <button
          type="button"
          onClick={onViewPlans}
          className="px-3.5 py-2 rounded-lg bg-amber-700 hover:bg-amber-800 text-white text-xs font-medium inline-flex items-center gap-1.5 shrink-0 whitespace-nowrap"
        >
          <Sparkles className="w-3.5 h-3.5" />
          View plans
        </button>
      )}
    </div>
  );
}
