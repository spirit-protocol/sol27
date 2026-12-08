// Layer 3 Spatial Pack Record Adapter Barrel (`sol27`-hardened, universal across all cultural agents).
//
// Module split (`tools/record/*`):
//   - `./record/normalizers.mjs`        — modalities, dates, slugs, CAS/MIME sniffers, claim & subtitle normalizers
//   - `./record/privacy-fence.mjs`      — NFKC + ReDoS marker compiler, local-path & address scrubbers, embargo fence, hybrid consent
//   - `./record/universal-compiler.mjs` — pure artist-agnostic plain-Git `<agent>-record/` compiler
//   - `./record/query-engine.mjs`       — `createSpatialRecordSource` cache, JSON-LD `getEntity`, `getLineage`, `search`, `getWalkManifest`, `getDiff`
//
// Design invariants:
//   - Contains ZERO artist PII, street addresses, or embargoed venue names in universal code.
//   - Strict public scope fence (`self/page.md` only, public rulings/claims only, rooms/* never read).
//   - Zero module-level mutable singletons: instantiate via `createSpatialRecordSource(opts)`.

export {
  ISO_DATE_RE,
  RAW_URL_SUBTITLE_RE,
  WORK_MODALITIES,
  VISUAL_WORK_MODALITIES,
  normalizeWorkModality,
  readJsonSafe,
  readJsonlSafe,
  sha256Text,
  parseCasSha256,
  sniffMime,
  slugify,
  toIsoDate,
  extractPostCutoffIsoDate,
  formatMonthLabel,
  formatShortMonthYear,
  parseDurationSec,
  unwrapStructuredPublicationProse,
  firstHeadingOrLine,
  claim,
  frameSizeFromAsset,
  normalizeEntityType,
  normalizeLiveEndpoint,
  normalizePhysicalSpec,
  sanitizeTextSubtitle,
} from './record/normalizers.mjs'

export {
  CURRENCY_RE,
  GENERIC_STREET_ADDR_RE,
  LOCAL_FS_PATH_RE,
  PRIVATE_SCOPE_RE,
  normalizeForMarkerScan,
  compileSafeMarkerPattern,
  loadPrivacyPatterns,
  scrubText,
  scrubStreetAddress,
  stripPrices,
  scrubRetiredPublicCopy,
  isStreetVenue,
  isEmbargoedSlug,
  isEmbargoedExhibition,
  buildEmbargoedVenuePatterns,
  isExcludedWork,
  isCrossingOrExcludedWork,
  hasValidHybridConsent,
  isRowPublicRuling,
  isClaimAllowedForMode,
  isRulingAllowedForMode,
  filterSelfFocusedPublicFacts,
  sanitizePublicClaimRow,
} from './record/privacy-fence.mjs'

export {
  readGitHead,
  loadDeclarativeSpatialConfig,
  loadGitAgentRecord,
} from './record/universal-compiler.mjs'

export {
  SPATIAL_PACK_VERSION,
  stemSearchToken,
  tokenizeNaturalQuery,
  matchNaturalQuery,
  findPlacement,
  buildRecordEntityJsonLd,
  buildRecordLineage,
  buildWalkManifestFromRecord,
  createSpatialRecordSource,
} from './record/query-engine.mjs'
