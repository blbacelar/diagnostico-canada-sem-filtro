const DASHBOARD_FALLBACK_PATH = "/dashboard";

/**
 * Keeps a deep link requested before authentication without accepting an
 * external or non-dashboard URL as a post-login destination.
 */
export function getSafeDashboardReturnPath(destination: string | null | undefined): string {
  if (!destination?.startsWith("/") || destination.startsWith("//")) {
    return DASHBOARD_FALLBACK_PATH;
  }

  try {
    const parsed = new URL(destination, "https://diagnostico.canadasemfiltro.ca");
    if (parsed.origin !== "https://diagnostico.canadasemfiltro.ca") {
      return DASHBOARD_FALLBACK_PATH;
    }

    const isDashboardPath = parsed.pathname === DASHBOARD_FALLBACK_PATH
      || parsed.pathname.startsWith(`${DASHBOARD_FALLBACK_PATH}/`);

    return isDashboardPath
      ? `${parsed.pathname}${parsed.search}${parsed.hash}`
      : DASHBOARD_FALLBACK_PATH;
  } catch {
    return DASHBOARD_FALLBACK_PATH;
  }
}
