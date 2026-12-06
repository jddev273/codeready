// Framework boilerplate profiles: path patterns for files whose repetition
// is framework convention, not actionable duplication.
//
// These suppress CLONE-DETECTION findings only — never metrics, completeness,
// or smells. The engine still analyzes these files for everything else.
//
// Conservative by design: a false positive here HIDES real duplication, so a
// pattern must only match files that are boilerplate by construction
// (generated code, or one-per-app convention files with framework-mandated
// shape). When in doubt, leave the file in: a noisy finding beats a hidden
// real clone.

/** Django: generated migrations + one-per-app convention files. */
const DJANGO_PATTERNS: RegExp[] = [
  /(^|\/)migrations\//, // generated migration files
  /(^|\/)apps\.py$/, // AppConfig subclass, one per app
  /(^|\/)urls\.py$/, // urlpatterns list, one per app
  // NOTE: admin.py deliberately NOT excluded — it routinely carries real
  // custom logic (inlines, actions, queryset overrides). A noisy finding
  // beats a hidden real clone.
];

/** Rails: generated migrations + the routes DSL. */
const RAILS_PATTERNS: RegExp[] = [
  /(^|\/)db\/migrate\//, // generated migration files
  /(^|\/)config\/routes\.rb$/, // routes DSL, one per app
];

/** All framework boilerplate patterns (Django + Rails). */
export const FRAMEWORK_BOILERPLATE_PATTERNS: readonly RegExp[] = [
  ...DJANGO_PATTERNS,
  ...RAILS_PATTERNS,
];

/**
 * True when relPath (repo-relative, forward slashes) is framework
 * boilerplate whose duplication findings should be suppressed.
 *
 * Covers exactly the engine's historical inline exclusions (migrations,
 * apps.py, urls.py) plus the Rails profiles.
 */
export function isFrameworkBoilerplate(relPath: string): boolean {
  const p = relPath.replace(/\\/g, "/");
  return FRAMEWORK_BOILERPLATE_PATTERNS.some((re) => re.test(p));
}
