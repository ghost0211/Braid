import { useI18n } from "../../i18n";
import { roundPercent, usageLevel } from "./quota-cycle-utils";

/**
 * Compact SVG ring that shows a quota usage percentage.
 * Colours come from semantic status tokens: < 60 ok, 60-84 warning, >= 85 danger.
 */
export function QuotaUsageDonut({
  percent,
  size = 38,
}: {
  percent: number | null | undefined;
  size?: number;
}) {
  const { locale, t } = useI18n();
  const hasValue =
    percent !== null && percent !== undefined && Number.isFinite(percent);
  const shown = hasValue ? roundPercent(percent) : null;
  const level = hasValue ? usageLevel(percent) : undefined;
  const stroke = 4;
  const radius = (size - stroke) / 2;
  const circumference = 2 * Math.PI * radius;
  const clamped = hasValue ? Math.min(100, Math.max(0, percent)) : 0;
  const dash = (clamped / 100) * circumference;
  const label =
    shown === null
      ? t("usage.cycle.donut.ariaEmpty")
      : t("usage.cycle.donut.aria", {
          percent: new Intl.NumberFormat(locale === "en" ? "en-US" : "zh-CN", {
            maximumFractionDigits: 0,
          }).format(shown),
        });

  return (
    <span
      className="quota-donut"
      data-level={level}
      style={{ width: size, height: size }}
    >
      <svg
        viewBox={`0 0 ${size} ${size}`}
        width={size}
        height={size}
        role="img"
        aria-label={label}
      >
        <circle
          className="quota-donut-track"
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          strokeWidth={stroke}
        />
        {hasValue && clamped > 0 && (
          <circle
            className="quota-donut-arc"
            cx={size / 2}
            cy={size / 2}
            r={radius}
            fill="none"
            strokeWidth={stroke}
            strokeLinecap="round"
            strokeDasharray={`${dash} ${circumference - dash}`}
            transform={`rotate(-90 ${size / 2} ${size / 2})`}
          />
        )}
      </svg>
      <span className="quota-donut-value" aria-hidden="true">
        {shown === null ? "—" : `${shown}%`}
      </span>
    </span>
  );
}
