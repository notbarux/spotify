import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertCircle,
  ArrowRightLeft,
  CheckCircle2,
  Disc3,
  Download,
  LoaderCircle,
  Search,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { SpotifyApi, SpotifyApiRequestError } from "./spotify";
import {
  analyzePlaylistTracks,
  exportOptimizerCache,
  getOptimizerOperations,
  recoverOptimizerOperation,
  replacePlaylistOccurrences,
  restorePlaylistReplacement,
  scanPlaylistOccurrences,
} from "./optimizer";
import { OptimizerPartialOperationError } from "./optimizer";
import { formatDate, formatDateTime } from "./date";
import type {
  OptimizerFinding,
  OptimizerAnalysisStats,
  OptimizerOperationJournal,
  OptimizerPlaylistScan,
  OptimizerScanResult,
  OptimizerUndoPlan,
  ReplacementResult,
} from "./optimizer";
import type { SpotifyPlaylist, SpotifyTrack } from "./types";

interface PlaylistOptimizerProps {
  api: SpotifyApi | null;
  playlists: SpotifyPlaylist[];
  userId: string;
}

interface OptimizerHistoryEntry {
  createdAt: string;
  sourceTitle: string;
  replacementTitle: string;
  completed: number;
  failed: number;
  occurrences: number;
  undoPlans?: OptimizerUndoPlan[];
  pendingRestorePlaylistIds?: string[];
  restored?: boolean;
}

type OptimizerFilter =
  | "all"
  | "single"
  | "editions"
  | "variants"
  | "high"
  | "review";

function formatElapsed(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const centiseconds = Math.floor((milliseconds % 1000) / 10);
  return hours > 0
    ? `${hours}h ${String(minutes).padStart(2, "0")}m ${String(seconds).padStart(2, "0")}s`
    : `${minutes}m ${String(seconds).padStart(2, "0")}.${String(centiseconds).padStart(2, "0")}s`;
}

function durationLabel(durationMs?: number): string {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs)) return "—";
  const seconds = Math.floor(durationMs / 1000);
  return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
}

function albumTypeLabel(type?: string): string {
  if (type === "single") return "Single";
  if (type === "compilation") return "Compilation";
  if (type === "album") return "Album";
  return "Pubblicazione non specificata";
}

function confidenceClass(confidence: string | null): string {
  if (confidence === "alta") return "optimizer-confidence-high";
  if (confidence === "media") return "optimizer-confidence-medium";
  return "optimizer-confidence-low";
}

function SpotifyTrackLink({
  track,
  children,
}: {
  track: SpotifyTrack;
  children: ReactNode;
}) {
  const url = track.external_urls?.spotify ||
    (track.id ? "https://open.spotify.com/track/" + track.id : "");
  return url ? (
    <a className="optimizer-spotify-link" href={url} target="_blank" rel="noreferrer">
      {children}
    </a>
  ) : (
    <span>{children}</span>
  );
}

function readHistory(userId: string): OptimizerHistoryEntry[] {
  try {
    const saved = localStorage.getItem("spotify-tools-optimizer-history:v1:" + userId);
    const parsed = JSON.parse(saved || "[]") as OptimizerHistoryEntry[];
    return Array.isArray(parsed) ? parsed.slice(0, 10) : [];
  } catch {
    return [];
  }
}

export default function PlaylistOptimizer({
  api,
  playlists,
  userId,
}: PlaylistOptimizerProps) {
  const [playlistSearch, setPlaylistSearch] = useState("");
  const [selectedPlaylistId, setSelectedPlaylistId] = useState("");
  const [analysisFindings, setAnalysisFindings] = useState<OptimizerFinding[]>([]);
  const [analysisPlaylist, setAnalysisPlaylist] = useState<SpotifyPlaylist | null>(null);
  const [analysisLoading, setAnalysisLoading] = useState(false);
  const [analysisProgress, setAnalysisProgress] = useState({ completed: 0, total: 0 });
  const [analysisStats, setAnalysisStats] = useState<OptimizerAnalysisStats>({
    cachedTracks: 0,
    checkpointFailures: 0,
    failedSearches: 0,
    truncatedSearches: 0,
    batchesCompleted: 0,
    batchesTotal: 0,
    requests: 0,
    searchRequests: 0,
    retries: 0,
    rateLimitResponses: 0,
    quotaExceededResponses: 0,
  });
  const [searchPacing, setSearchPacing] = useState("300");
  const [searchDepth, setSearchDepth] = useState("1");
  const [analysisPaused, setAnalysisPaused] = useState(false);
  const [runMetrics, setRunMetrics] = useState<{
    elapsedMs: number;
    playlistItems: number;
    uniqueTracks: number;
    processedTracks: number;
    cachedTracks: number;
    requests: number;
    searchRequests: number;
    retries: number;
    rateLimitResponses: number;
    quotaExceededResponses: number;
    failedSearches: number;
    truncatedSearches: number;
    checkpointFailures: number;
    batchesCompleted: number;
    batchesTotal: number;
    alternatives: number;
    recommendations: number;
    highConfidence: number;
    mediumConfidence: number;
    lowConfidence: number;
    searchPages: number;
    searchDepth: number;
  } | null>(null);
  const [showAnalysisModal, setShowAnalysisModal] = useState(false);
  const pauseAnalysisRef = useRef(false);
  const [optimizerOperations, setOptimizerOperations] = useState<OptimizerOperationJournal[]>([]);
  const [recoveringOperationId, setRecoveringOperationId] = useState<string | null>(null);
  const [filter, setFilter] = useState<OptimizerFilter>("all");
  const [selectedFindingId, setSelectedFindingId] = useState("");
  const [selectedAlternativeIds, setSelectedAlternativeIds] = useState<Record<string, string>>({});
  const [scanResults, setScanResults] = useState<OptimizerPlaylistScan[]>([]);
  const [scanErrors, setScanErrors] = useState<string[]>([]);
  const [scanLoading, setScanLoading] = useState(false);
  const [scanProgress, setScanProgress] = useState({ completed: 0, total: 0 });
  const [selectedOccurrenceKeys, setSelectedOccurrenceKeys] = useState<string[]>([]);
  const [globalPropagationEnabled, setGlobalPropagationEnabled] = useState(true);
  const [applyLoading, setApplyLoading] = useState(false);
  const [operationResults, setOperationResults] = useState<
    Array<ReplacementResult | { playlistName: string; detail: string; status: "failed" }>
  >([]);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [history, setHistory] = useState<OptimizerHistoryEntry[]>(() => readHistory(userId));
  const [restoringHistoryId, setRestoringHistoryId] = useState<string | null>(null);
  const [cacheExportLoading, setCacheExportLoading] = useState(false);


  useEffect(() => {
    let active = true;
    getOptimizerOperations(userId)
      .then((operations) => {
        if (active) setOptimizerOperations(operations);
      })
      .catch(() => {
        if (active) setOptimizerOperations([]);
      });
    return () => {
      active = false;
    };
  }, [userId]);

  async function refreshOptimizerOperations(): Promise<void> {
    try {
      setOptimizerOperations(await getOptimizerOperations(userId));
    } catch (loadError) {
      setError(
        "Impossibile leggere il registro delle operazioni: " +
          (loadError instanceof Error ? loadError.message : String(loadError))
      );
    }
  }

  async function recoverPendingOperation(
    operation: OptimizerOperationJournal
  ): Promise<void> {
    if (!api || recoveringOperationId) return;
    setRecoveringOperationId(operation.id);
    setError("");
    setNotice("");
    try {
      await recoverOptimizerOperation(api, operation);
      await refreshOptimizerOperations();
      if (operation.kind === "restore") {
        const updatedHistory = history.map((entry) => {
          const pending = (entry.pendingRestorePlaylistIds || []).filter(
            (playlistId) => playlistId !== operation.playlistId
          );
          return {
            ...entry,
            pendingRestorePlaylistIds: pending,
            restored: (entry.undoPlans || []).length === 0 && pending.length === 0,
          };
        });
        setHistory(updatedHistory);
        try {
          localStorage.setItem(
            "spotify-tools-optimizer-history:v1:" + userId,
            JSON.stringify(updatedHistory)
          );
        } catch {
          // The operation journal remains authoritative if local history cannot be saved.
        }
      }
      setNotice(
        operation.kind === "restore"
          ? "Ripristino completato e verificato per " + operation.playlistName + "."
          : "Sostituzione completata e verificata per " + operation.playlistName + "."
      );
    } catch (recoveryError) {
      await refreshOptimizerOperations();
      setError(
        recoveryError instanceof Error
          ? recoveryError.message
          : String(recoveryError)
      );
    } finally {
      setRecoveringOperationId(null);
    }
  }

  const visiblePlaylists = useMemo(() => {
    const query = playlistSearch.trim().toLocaleLowerCase();
    return [...playlists]
      .filter((playlist) => !query || playlist.name.toLocaleLowerCase().includes(query))
      .sort((left, right) => left.name.localeCompare(right.name, "it", { sensitivity: "base" }));
  }, [playlists, playlistSearch]);

  const selectedPlaylist = playlists.find((playlist) => playlist.id === selectedPlaylistId) || null;

  const filteredFindings = useMemo(() => {
    return analysisFindings.filter((finding) => {
      // Show a row only when the optimizer has an actual recommendation.
      if (!finding.recommendation) return false;
      if (filter === "single") return finding.category === "single-in-album";
      if (filter === "editions") return finding.category === "same-recording";
      if (filter === "variants") return finding.category === "possible-version";
      if (filter === "high") return finding.confidence === "alta";
      if (filter === "review") return finding.confidence === "media" || finding.confidence === "bassa";
      return true;
    });
  }, [analysisFindings, filter]);

  const selectedFinding = analysisFindings.find((finding) => finding.id === selectedFindingId) || null;
  const selectedAlternative = selectedFinding
    ? selectedFinding.alternatives.find(
        (alternative) => alternative.track.id === selectedAlternativeIds[selectedFinding.id]
      ) || selectedFinding.recommendation
    : null;

  function getDisplayedAlternative(
    finding: OptimizerFinding
  ): OptimizerFinding["recommendation"] {
    return (
      finding.alternatives.find(
        (alternative) => alternative.track.id === selectedAlternativeIds[finding.id]
      ) || finding.recommendation
    );
  }

  const selectedOccurrenceCount = selectedOccurrenceKeys.length;
  const editableOccurrences = scanResults.reduce(
    (total, scan) => total + (scan.canEdit ? scan.matches.length : 0),
    0
  );

  async function analyzeSelectedPlaylist(): Promise<void> {
    if (!api || !selectedPlaylist) return;
    setAnalysisLoading(true);
    setRunMetrics(null);
    setShowAnalysisModal(false);
    let runFindings: OptimizerFinding[] = [];
    let playlistItemCount = 0;
    let uniqueTrackCount = 0;
    let latestStats: OptimizerAnalysisStats = {
      cachedTracks: 0, checkpointFailures: 0, failedSearches: 0,
      truncatedSearches: 0, batchesCompleted: 0, batchesTotal: 0,
      requests: 0, searchRequests: 0, retries: 0,
      rateLimitResponses: 0, quotaExceededResponses: 0,
    };
    const runStartedAt = performance.now();
    setAnalysisFindings([]);
    setAnalysisPlaylist(selectedPlaylist);
    setSelectedFindingId("");
    setScanResults([]);
    setScanErrors([]);
    setSelectedOccurrenceKeys([]);
    setGlobalPropagationEnabled(true);
    setOperationResults([]);
    setNotice("");
    setError("");
    setAnalysisProgress({ completed: 0, total: 0 });
    setAnalysisPaused(false);
    pauseAnalysisRef.current = false;
    setAnalysisStats({
      cachedTracks: 0,
      checkpointFailures: 0,
      failedSearches: 0,
      truncatedSearches: 0,
      batchesCompleted: 0,
      batchesTotal: 0,
      requests: 0,
      searchRequests: 0,
      retries: 0,
      rateLimitResponses: 0,
      quotaExceededResponses: 0,
    });

    try {
      api.setSearchRequestIntervalMs(Number(searchPacing));
      api.resetRequestMetrics();
      const items = await api.getPlaylistItems(selectedPlaylist.id);
      playlistItemCount = items.length;
      const findings = await analyzePlaylistTracks(
        api,
        items,
        (completed, total, stats) => {
          uniqueTrackCount = total;
          latestStats = stats;
          setAnalysisProgress({ completed, total });
          setAnalysisStats(stats);
        },
        {
          batchSize: 100,
          maxSearchPages: Number(searchDepth),
          shouldPause: () => pauseAnalysisRef.current,
          onBatchComplete: (partialFindings, stats) => {
            runFindings = partialFindings;
            latestStats = stats;
            setAnalysisFindings(partialFindings);
            setAnalysisStats(stats);
          },
        }
      );
      runFindings = findings;
      setAnalysisFindings(findings);
      const paused = pauseAnalysisRef.current;
      setAnalysisPaused(paused);
      const suggestions = findings.filter((finding) => finding.recommendation).length;
      setNotice(
        paused
          ? "Analisi in pausa: " + findings.length +
            " brani unici salvati. Premi Riprendi analisi per continuare."
          : "Analisi completata: " +
            items.length +
            " elementi letti, " +
            suggestions +
            " tracce con possibili versioni alternative."
      );
    } catch (requestError) {
      const requestMetrics = api.getRequestMetrics();
      latestStats = {
        ...latestStats,
        requests: requestMetrics.totalRequests,
        searchRequests: requestMetrics.searchRequests,
        retries: requestMetrics.retries,
        rateLimitResponses: requestMetrics.rateLimitResponses,
        quotaExceededResponses: requestMetrics.quotaExceededResponses,
      };
      setAnalysisStats((current) => ({
        ...current,
        requests: requestMetrics.totalRequests,
        searchRequests: requestMetrics.searchRequests,
        retries: requestMetrics.retries,
        rateLimitResponses: requestMetrics.rateLimitResponses,
        quotaExceededResponses: requestMetrics.quotaExceededResponses,
      }));
      const resumableLimit =
        requestError instanceof SpotifyApiRequestError &&
        (requestError.isQuotaExceeded || requestError.isRateLimited);
      setError(
        "Analisi interrotta: " +
          (requestError instanceof Error ? requestError.message : String(requestError)) +
          (resumableLimit
            ? " I brani completati sono salvati nel checkpoint locale: avvia nuovamente l'analisi per riprendere senza ripeterli."
            : "")
      );
    } finally {
      const requestMetrics = api.getRequestMetrics();
      const completedAt = performance.now();
      const recommendations = runFindings.filter((finding) => finding.recommendation).length;
      setRunMetrics({
        elapsedMs: completedAt - runStartedAt,
        playlistItems: playlistItemCount,
        uniqueTracks: uniqueTrackCount,
        processedTracks: runFindings.length,
        cachedTracks: latestStats.cachedTracks,
        requests: requestMetrics.totalRequests,
        searchRequests: requestMetrics.searchRequests,
        retries: requestMetrics.retries,
        rateLimitResponses: requestMetrics.rateLimitResponses,
        quotaExceededResponses: requestMetrics.quotaExceededResponses,
        failedSearches: latestStats.failedSearches,
        truncatedSearches: latestStats.truncatedSearches,
        checkpointFailures: latestStats.checkpointFailures,
        batchesCompleted: latestStats.batchesCompleted,
        batchesTotal: latestStats.batchesTotal,
        alternatives: runFindings.reduce((sum, finding) => sum + finding.alternatives.length, 0),
        recommendations,
        highConfidence: runFindings.filter((finding) => finding.confidence === "alta").length,
        mediumConfidence: runFindings.filter((finding) => finding.confidence === "media").length,
        lowConfidence: runFindings.filter((finding) => finding.confidence === "bassa").length,
        searchPages: runFindings.reduce((sum, finding) => sum + (finding.searchPages || 0), 0),
        searchDepth: Number(searchDepth),
      });
      setAnalysisLoading(false);
    }
  }

  function pauseAnalysis(): void {
    pauseAnalysisRef.current = true;
  }

  async function prepareGlobalReplacement(finding: OptimizerFinding): Promise<void> {
    const chosenAlternative =
      finding.alternatives.find(
        (alternative) => alternative.track.id === selectedAlternativeIds[finding.id]
      ) || finding.recommendation;
    if (!api || !chosenAlternative || chosenAlternative.confidence === "bassa") return;

    setSelectedFindingId(finding.id);
    setSelectedAlternativeIds((current) => ({
      ...current,
      [finding.id]: chosenAlternative.track.id,
    }));
    setScanLoading(true);
    setScanResults([]);
    setScanErrors([]);
    setSelectedOccurrenceKeys([]);
    setOperationResults([]);
    setNotice("");
    setError("");
    setScanProgress({ completed: 0, total: 0 });

    try {
      const result: OptimizerScanResult = await scanPlaylistOccurrences(
        api,
        playlists,
        userId,
        finding.sourceTrack,
        (completed, total) => setScanProgress({ completed, total })
      );
      setScanResults(result.playlists);
      setScanErrors(result.errors);
      setSelectedOccurrenceKeys(
        result.playlists.flatMap((scan) =>
          scan.canEdit
            ? scan.matches
                .filter((match) => match.matchType === "spotify-id")
                .map((match) => scan.playlist.id + "::" + match.position)
            : []
        )
      );
      if (!result.playlists.length) {
        setNotice("La traccia non è stata trovata nelle playlist accessibili.");
      }
    } catch (scanError) {
      setError(
        "Ricerca globale non riuscita: " +
          (scanError instanceof Error ? scanError.message : String(scanError))
      );
    } finally {
      setScanLoading(false);
    }
  }

  function toggleGlobalPropagation(enabled: boolean): void {
    setGlobalPropagationEnabled(enabled);
    setSelectedOccurrenceKeys(
      scanResults.flatMap((scan) =>
        scan.canEdit && (enabled || scan.playlist.id === analysisPlaylist?.id)
          ? scan.matches
              .filter((match) => match.matchType === "spotify-id")
              .map((match) => scan.playlist.id + "::" + match.position)
          : []
      )
    );
  }

  function toggleOccurrence(key: string): void {
    setSelectedOccurrenceKeys((current) =>
      current.includes(key)
        ? current.filter((value) => value !== key)
        : [...current, key]
    );
  }

  function togglePlaylistOccurrences(scan: OptimizerPlaylistScan): void {
    if (!scan.canEdit) return;
    const keys = scan.matches.map(
      (match) => scan.playlist.id + "::" + match.position
    );
    const allSelected = keys.every((key) => selectedOccurrenceKeys.includes(key));
    setSelectedOccurrenceKeys((current) =>
      allSelected
        ? current.filter((key) => !keys.includes(key))
        : [...new Set([...current, ...keys])]
    );
  }

  async function applySelectedReplacements(): Promise<void> {
    if (!api || !selectedFinding || !selectedAlternative || applyLoading) return;

    const replacementTrack = selectedAlternative.track;
    const selectedByPlaylist = scanResults
      .map((scan) => ({
        scan,
        positions: scan.matches
          .filter((match) =>
            selectedOccurrenceKeys.includes(
              scan.playlist.id + "::" + match.position
            )
          )
          .map((match) => match.position),
      }))
      .filter((entry) => entry.positions.length > 0);

    if (!selectedByPlaylist.length) {
      setError("Seleziona almeno un'occorrenza modificabile.");
      return;
    }
    if (
      selectedAlternative.confidence === "bassa" ||
      !window.confirm(
        "Confermi la sostituzione di " +
          selectedOccurrenceCount +
          " occorrenze in " +
          selectedByPlaylist.length +
          " playlist? L'operazione non è atomica; ogni playlist verrà verificata dopo la modifica."
      )
    ) {
      return;
    }

    setApplyLoading(true);
    setOperationResults([]);
    setError("");
    setNotice("");

    const results: Array<
      ReplacementResult | { playlistName: string; detail: string; status: "failed" }
    > = [];

    for (const entry of selectedByPlaylist) {
      try {
        const result = await replacePlaylistOccurrences(
          api,
          entry.scan,
          selectedFinding.sourceTrack,
          replacementTrack,
          entry.positions,
          userId
        );
        results.push(result);
      } catch (requestError) {
        results.push({
          playlistName: entry.scan.playlist.name,
          status: "failed",
          detail:
            requestError instanceof Error
              ? requestError.message
              : String(requestError),
        });
        setOperationResults([...results]);
        if (
          (requestError instanceof SpotifyApiRequestError &&
            (requestError.isQuotaExceeded || requestError.isRateLimited)) ||
          requestError instanceof OptimizerPartialOperationError
        ) {
          break;
        }
      }
      setOperationResults([...results]);
    }

    const completed = results.filter((result) => result.status === "completed");
    const failed = results.filter((result) => result.status !== "completed");
    const occurrences = completed.reduce(
      (total, result) =>
        total + (result.status === "completed" ? result.replacedOccurrences : 0),
      0
    );
    const reportEntry: OptimizerHistoryEntry = {
      createdAt: new Date().toISOString(),
      sourceTitle: selectedFinding.sourceTrack.name,
      replacementTitle: replacementTrack.name,
      completed: completed.length,
      failed: failed.length,
      occurrences,
      undoPlans: completed.flatMap((result) =>
        result.status === "completed" && result.undoPlan ? [result.undoPlan] : []
      ),
    };
    const nextHistory = [reportEntry, ...history].slice(0, 10);
    setHistory(nextHistory);
    try {
      localStorage.setItem(
        "spotify-tools-optimizer-history:v1:" + userId,
        JSON.stringify(nextHistory)
      );
    } catch {
      // The report remains visible during this session if storage is unavailable.
    }

    await refreshOptimizerOperations();
    setNotice(
      completed.length +
        " playlist verificate, " +
        occurrences +
        " occorrenze sostituite; " +
        failed.length +
        " operazioni da controllare."
    );
    setApplyLoading(false);
  }


  async function downloadOptimizerCache(): Promise<void> {
    if (cacheExportLoading) return;
    setCacheExportLoading(true);
    setError("");
    setNotice("");
    try {
      const cacheExport = await exportOptimizerCache();
      const blob = new Blob([JSON.stringify(cacheExport, null, 2)], {
        type: "application/json;charset=utf-8",
      });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "spotify-optimizer-cache-" +
        new Date().toISOString().replace(/[:.]/g, "-") + ".json";
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      setNotice("Esportazione cache completata: " +
        cacheExport.entryCount + " voci incluse nel file JSON.");
    } catch (exportError) {
      setError("Esportazione cache non riuscita: " +
        (exportError instanceof Error ? exportError.message : String(exportError)));
    } finally {
      setCacheExportLoading(false);
    }
  }

  async function restoreHistoryEntry(entry: OptimizerHistoryEntry): Promise<void> {
    if (!api || restoringHistoryId) return;
    const plans = entry.undoPlans || [];
    if (!plans.length || entry.restored) return;
    if (
      !window.confirm(
        "Ripristinare le sostituzioni registrate in " +
          plans.length +
          " playlist? Il ripristino viene bloccato se una playlist è cambiata dopo l'operazione."
      )
    ) {
      return;
    }

    setRestoringHistoryId(entry.createdAt);
    const remainingPlans: OptimizerUndoPlan[] = [];
    const pendingRestorePlaylistIds = [...(entry.pendingRestorePlaylistIds || [])];
    let restoredCount = 0;
    const errors: string[] = [];

    for (let index = 0; index < plans.length; index += 1) {
      const plan = plans[index];
      try {
        await restorePlaylistReplacement(api, plan, userId);
        restoredCount += 1;
      } catch (restoreError) {
        const requiresJournalRecovery =
          restoreError instanceof OptimizerPartialOperationError;
        if (requiresJournalRecovery) {
          pendingRestorePlaylistIds.push(plan.playlistId);
        } else {
          remainingPlans.push(plan);
        }
        errors.push(
          plan.playlistName +
            ": " +
            (restoreError instanceof Error ? restoreError.message : String(restoreError))
        );
        if (
          requiresJournalRecovery ||
          (restoreError instanceof SpotifyApiRequestError &&
            (restoreError.isQuotaExceeded || restoreError.isRateLimited))
        ) {
          // The operation panel owns partial journal-backed restores.
          // Keep the current history plan only when no mutation journal exists.
          remainingPlans.push(...plans.slice(index + 1));
          break;
        }
      }
    }

    const updatedHistory = history.map((item) =>
      item.createdAt === entry.createdAt
        ? {
            ...item,
            undoPlans: remainingPlans,
            pendingRestorePlaylistIds: [...new Set(pendingRestorePlaylistIds)],
            restored:
              remainingPlans.length === 0 &&
              pendingRestorePlaylistIds.length === 0,
          }
        : item
    );
    setHistory(updatedHistory);
    try {
      localStorage.setItem(
        "spotify-tools-optimizer-history:v1:" + userId,
        JSON.stringify(updatedHistory)
      );
    } catch {
      // The visible state remains available for this session.
    }

    await refreshOptimizerOperations();
    setNotice(
      restoredCount +
        " playlist ripristinate." +
        (errors.length ? " " + errors.length + " ripristini non eseguiti." : "")
    );
    if (errors.length) setError(errors.join(" · "));
    setRestoringHistoryId(null);
  }

  return (
    <div className="optimizer-page">
      <section className="page-heading">
        <div>
          <div className="eyebrow"><span className="eyebrow-line" /> CATALOGO SPOTIFY</div>
          <h1>Playlist <span>Optimizer</span></h1>
          <p>Individua versioni alternative della stessa registrazione e prepara sostituzioni verificabili anche sulle altre playlist.</p>
        </div>
      </section>

      {notice && (
        <div className="notice toast-notice" role="status" aria-live="polite">
          <CheckCircle2 size={18} />
          <span>{notice}</span>
        </div>
      )}
      {error && (
        <div className="error-banner" role="alert">
          <AlertCircle size={18} />
          <span>{error}</span>
        </div>
      )}

      <section className="workflow-panel optimizer-panel">
        <div className="panel-heading panel-heading-split">
          <div className="panel-heading-copy">
            <h2>1. Seleziona la playlist da analizzare</h2>
            <p>La playlist selezionata determina le tracce da analizzare; la ricerca delle occorrenze successive copre tutte le playlist restituite dal tuo account.</p>
          </div>
          <span className="list-count">{playlists.length} playlist disponibili</span>
        </div>

        <div className="search-field optimizer-search">
          <Search size={16} />
          <input
            value={playlistSearch}
            onChange={(event) => setPlaylistSearch(event.target.value)}
            placeholder="Cerca una playlist per nome…"
            aria-label="Cerca playlist"
          />
        </div>

        {visiblePlaylists.length ? (
          <div className="optimizer-playlist-grid">
            {visiblePlaylists.map((playlist) => (
              <button
                type="button"
                key={playlist.id}
                className={
                  "optimizer-playlist-option" +
                  (selectedPlaylistId === playlist.id ? " selected" : "")
                }
                onClick={() => {
                  setSelectedPlaylistId(playlist.id);
                  setAnalysisProgress({ completed: 0, total: 0 });
                  setAnalysisStats({
                    cachedTracks: 0,
                    checkpointFailures: 0,
                    failedSearches: 0,
                    truncatedSearches: 0,
                    batchesCompleted: 0,
                    batchesTotal: 0,
                    requests: 0,
                    searchRequests: 0,
                    retries: 0,
                    rateLimitResponses: 0,
                    quotaExceededResponses: 0,
                  });
                  setAnalysisPaused(false);
                  setRunMetrics(null);
                  setShowAnalysisModal(false);
                  pauseAnalysisRef.current = false;
                }}
              >
                <span className="optimizer-cover">
                  {playlist.images?.[0]?.url
                    ? <img src={playlist.images[0].url} alt="" />
                    : <Disc3 size={22} />}
                </span>
                <span className="optimizer-playlist-copy">
                  <strong>{playlist.name}</strong>
                  <small>
                    {playlist.items?.total ?? playlist.tracks?.total ?? "—"} tracce ·{" "}
                    {playlist.owner?.display_name || playlist.owner?.id || "Proprietario non disponibile"}
                  </small>
                </span>
                <span className="optimizer-radio-dot" />
              </button>
            ))}
          </div>
        ) : (
          <div className="empty-state">Nessuna playlist corrisponde alla ricerca.</div>
        )}

        <div className="optimizer-action-row">
          <button
            type="button"
            className="secondary-button optimizer-cache-export-button"
            disabled={cacheExportLoading}
            onClick={downloadOptimizerCache}
          >
            {cacheExportLoading
              ? <><LoaderCircle className="spin" size={15} /> Esportazione…</>
              : <><Download size={15} /> Esporta cache JSON</>}
          </button>
          <button
            type="button"
            className="primary-button"
            disabled={!api || !selectedPlaylist || analysisLoading}
            onClick={analyzeSelectedPlaylist}
          >
            {analysisLoading
              ? <><LoaderCircle className="spin" size={16} /> Analisi in corso…</>
              : analysisPaused || (analysisProgress.completed > 0 && analysisProgress.completed < analysisProgress.total)
                ? <><Sparkles size={16} /> Riprendi analisi <ArrowRightLeft size={16} /></>
                : <><Sparkles size={16} /> Analizza playlist <ArrowRightLeft size={16} /></>}
          </button>
          <label className="optimizer-pacing">
            <span>Ritmo ricerche</span>
            <select
              value={searchPacing}
              disabled={analysisLoading}
              onChange={(event) => setSearchPacing(event.target.value)}
              aria-label="Ritmo delle richieste di ricerca Spotify"
            >
              <option value="300">Prudente · 300 ms</option>
              <option value="180">Bilanciato · 180 ms</option>
              <option value="80">Più rapido · 80 ms</option>
            </select>
          </label>
          <label className="optimizer-pacing">
            <span>Profondità ricerca</span>
            <select
              value={searchDepth}
              disabled={analysisLoading}
              onChange={(event) => setSearchDepth(event.target.value)}
              aria-label="Numero massimo di pagine per query"
            >
              <option value="1">Rapida · 10 risultati</option>
              <option value="2">Bilanciata · 20 risultati</option>
              <option value="3">Estesa · 30 risultati</option>
            </select>
          </label>
          {analysisLoading && (
            <button type="button" className="secondary-button" onClick={pauseAnalysis}>
              Metti in pausa dopo il blocco corrente
            </button>
          )}
          {analysisProgress.total > 0 && (
            <div className="optimizer-analysis-metrics" aria-live="polite">
              <span>
                {analysisProgress.completed} / {analysisProgress.total} brani unici
              </span>
              <span>
                Blocchi: {analysisStats.batchesCompleted} / {analysisStats.batchesTotal}
              </span>
              <span>Checkpoint: {analysisStats.cachedTracks} recuperati</span>
              <span>
                Richieste: {analysisStats.requests} · Search: {analysisStats.searchRequests}
              </span>
              <span>
                Retry: {analysisStats.retries} · 429: {analysisStats.rateLimitResponses} · quota: {analysisStats.quotaExceededResponses}
              </span>
              <span>Query limitate: {analysisStats.truncatedSearches}</span>
              <span>Ricerche fallite: {analysisStats.failedSearches}</span>
              {analysisStats.checkpointFailures > 0 && (
                <span className="optimizer-checkpoint-warning">
                  Checkpoint non salvati: {analysisStats.checkpointFailures}
                </span>
              )}
            </div>
          )}
          {runMetrics && !analysisLoading && (
            <div className="optimizer-run-report-action">
              <span>Run {analysisPaused ? "in pausa" : "terminata"} · {formatElapsed(runMetrics.elapsedMs)}</span>
              <button type="button" className="secondary-button" onClick={() => setShowAnalysisModal(true)}>
                Analisi della run
              </button>
            </div>
          )}
          <p className="optimizer-local-cache-note">
            Cache, checkpoint e registro delle modifiche sono salvati in questo browser (IndexedDB, con fallback locale). Non sono sincronizzati tra dispositivi: non cancellare i dati del sito finché ci sono analisi o operazioni da riprendere.
          </p>
        </div>
      </section>

      {analysisPlaylist && (
        <section className="workflow-panel optimizer-panel">
          <div className="panel-heading panel-heading-split">
            <div className="panel-heading-copy">
              <h2>2. Risultati dell'analisi</h2>
              <p>
                Playlist: <strong>{analysisPlaylist.name}</strong>. Il confronto usa prima l'ISRC; in sua assenza o quando non emerge un album alternativo, usa titolo, artista, durata e indicazione explicit.
              </p>
            </div>
            <div className="optimizer-result-count">
              <strong>{analysisFindings.filter((finding) => finding.recommendation).length}</strong>
              <small>possibili sostituzioni</small>
            </div>
          </div>

          <div className="optimizer-filter-row">
            <label htmlFor="optimizer-filter">Filtra risultati</label>
            <select
              id="optimizer-filter"
              value={filter}
              onChange={(event) => setFilter(event.target.value as OptimizerFilter)}
            >
              <option value="all">Tutte le tracce analizzate</option>
              <option value="single">Singoli presenti anche in album</option>
              <option value="editions">Stessa registrazione / edizioni</option>
              <option value="variants">Remix e versioni alternative</option>
              <option value="high">Affidabilità alta</option>
              <option value="review">Da verificare</option>
            </select>
          </div>

          {analysisLoading && (
            <div className="loading-state">
              <LoaderCircle className="spin" />
              Analisi catalogo Spotify in corso… I risultati vengono mostrati a blocchi.
            </div>
          )}
          {analysisFindings.some((finding) => finding.searchTruncated) && (
            <div className="optimizer-truncation-warning">
              Alcune ricerche hanno raggiunto il limite di profondità configurato. I risultati sono parziali: estendi la profondità prima di concludere che non esistano alternative.
            </div>
          )}
          {filteredFindings.length ? (
            <div className="optimizer-findings">
              {filteredFindings.map((finding) => (
                <article className="optimizer-finding" key={finding.id}>
                  <div className="optimizer-finding-header">
                    <div className="optimizer-track-summary">
                      <strong>
                        <SpotifyTrackLink track={finding.sourceTrack}>
                          {finding.sourceTrack.name}
                        </SpotifyTrackLink>
                      </strong>
                      <span>
                        {(finding.sourceTrack.artists || []).map((artist) => artist.name).join(", ")} ·{" "}
                        {finding.sourceTrack.album?.name || "Album non disponibile"}
                      </span>
                    </div>
                    <div className="optimizer-finding-badges">
                      {finding.confidence && (
                        <span className={"optimizer-confidence " + confidenceClass(finding.confidence)}>
                          Affidabilità {finding.confidence}
                        </span>
                      )}
                      <span className="optimizer-category">
                        {finding.category === "single-in-album"
                          ? "Single → Album"
                          : finding.category === "same-recording"
                            ? "Stessa registrazione"
                            : finding.category === "possible-version"
                              ? "Versione da verificare"
                              : "Nessuna corrispondenza"}
                      </span>
                    </div>
                  </div>

                  {getDisplayedAlternative(finding) ? (
                    <div className="optimizer-comparison">
                      <div className="optimizer-version">
                        <div className="optimizer-version-header">
                          <span className="optimizer-version-cover">
                            {finding.sourceTrack.album?.images?.[0]?.url
                              ? <img src={finding.sourceTrack.album.images[0].url} alt="" />
                              : <Disc3 size={20} />}
                          </span>
                          <div>
                            <small>VERSIONE ATTUALE</small>
                            <strong>
                              <SpotifyTrackLink track={finding.sourceTrack}>
                                {finding.sourceTrack.name}
                              </SpotifyTrackLink>
                            </strong>
                            <span>{albumTypeLabel(finding.sourceTrack.album?.album_type)} · {finding.sourceTrack.album?.name || "Album sconosciuto"}</span>
                            <span>{formatDate(finding.sourceTrack.album?.release_date)}</span>
                          </div>
                        </div>
                        <div className="optimizer-version-metadata">
                          <span>Spotify ID: {finding.sourceTrack.id}</span>
                          <span>ISRC: {finding.sourceTrack.external_ids?.isrc || "Non disponibile"}</span>
                          <span>Durata: {durationLabel(finding.sourceTrack.duration_ms)} · Explicit: {finding.sourceTrack.explicit ? "Sì" : "No"}</span>
                          <span>Disco {finding.sourceTrack.disc_number ?? "—"} · Traccia {finding.sourceTrack.track_number ?? "—"}</span>
                          <span>Mercati: {finding.sourceTrack.available_markets?.length ?? "Non disponibili"}</span>
                          {finding.sourceTrack.linked_from?.id && (
                            <span>Rilink Spotify da ID: {finding.sourceTrack.linked_from.id}</span>
                          )}
                          <span>Artisti: {(finding.sourceTrack.artists || []).map((artist) => artist.name).join(", ")}</span>
                        </div>
                      </div>
                      <div className="optimizer-comparison-arrow"><ArrowRightLeft size={17} /></div>
                      <div className="optimizer-version optimizer-version-recommended">
                        <div className="optimizer-version-header">
                          <span className="optimizer-version-cover">
                            {getDisplayedAlternative(finding)!.track.album?.images?.[0]?.url
                              ? <img src={getDisplayedAlternative(finding)!.track.album.images[0].url} alt="" />
                              : <Disc3 size={20} />}
                          </span>
                          <div>
                            <small>VERSIONE CONSIGLIATA</small>
                            <strong>
                              <SpotifyTrackLink track={getDisplayedAlternative(finding)!.track}>
                                {getDisplayedAlternative(finding)!.track.name}
                              </SpotifyTrackLink>
                            </strong>
                            <span>{albumTypeLabel(getDisplayedAlternative(finding)!.track.album?.album_type)} · {getDisplayedAlternative(finding)!.track.album?.name || "Album sconosciuto"}</span>
                            <span>{formatDate(getDisplayedAlternative(finding)!.track.album?.release_date)}</span>
                          </div>
                        </div>
                        <div className="optimizer-version-metadata">
                          <span>Spotify ID: {getDisplayedAlternative(finding)!.track.id}</span>
                          <span>ISRC: {getDisplayedAlternative(finding)!.track.external_ids?.isrc || "Non disponibile"}</span>
                          <span>Durata: {durationLabel(getDisplayedAlternative(finding)!.track.duration_ms)} · Explicit: {getDisplayedAlternative(finding)!.track.explicit ? "Sì" : "No"}</span>
                          <span>Disco {getDisplayedAlternative(finding)!.track.disc_number ?? "—"} · Traccia {getDisplayedAlternative(finding)!.track.track_number ?? "—"}</span>
                          <span>Mercati: {getDisplayedAlternative(finding)!.track.available_markets?.length ?? "Non disponibili"}</span>
                          {getDisplayedAlternative(finding)!.track.linked_from?.id && (
                            <span>Rilink Spotify da ID: {getDisplayedAlternative(finding)!.track.linked_from!.id}</span>
                          )}
                          <span>Artisti: {(getDisplayedAlternative(finding)!.track.artists || []).map((artist) => artist.name).join(", ")}</span>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="optimizer-unresolved">
                      Nessuna versione alternativa sufficientemente verificabile trovata.
                    </div>
                  )}

                  <p className="optimizer-reason">{finding.reason}</p>

                  {finding.alternatives.filter((alternative) => alternative.confidence !== "bassa").length > 1 && (
                    <label className="optimizer-version-picker">
                      <span>Versione da usare</span>
                      <select
                        value={
                          selectedAlternativeIds[finding.id] ||
                          getDisplayedAlternative(finding)?.track.id ||
                          ""
                        }
                        onChange={(event) =>
                          setSelectedAlternativeIds((current) => ({
                            ...current,
                            [finding.id]: event.target.value,
                          }))
                        }
                      >
                        {finding.alternatives
                          .filter((alternative) => alternative.confidence !== "bassa")
                          .map((alternative) => (
                            <option key={alternative.track.id} value={alternative.track.id}>
                              {alternative.track.album?.name || alternative.track.name} · {alternative.confidence}
                            </option>
                          ))}
                      </select>
                    </label>
                  )}

                  {finding.alternatives.length > 0 && (
                    <details className="optimizer-alternatives">
                      <summary>Visualizza tutte le versioni individuate ({finding.alternatives.length})</summary>
                      {finding.alternatives.map((alternative) => (
                        <div className="optimizer-alternative-row" key={alternative.track.id}>
                          <span>
                            <SpotifyTrackLink track={alternative.track}>
                              {alternative.track.name}
                            </SpotifyTrackLink>
                            {" · "}{alternative.track.album?.name || "Album sconosciuto"}
                          </span>
                          <span className={"optimizer-confidence " + confidenceClass(alternative.confidence)}>
                            {alternative.confidence}
                          </span>
                        </div>
                      ))}
                    </details>
                  )}

                  {finding.recommendation && (
                    <div className="optimizer-finding-actions">
                      {finding.confidence === "bassa" ? (
                        <span className="optimizer-warning">
                          Corrispondenza incerta: non è disponibile la sostituzione.
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="secondary-button"
                          disabled={scanLoading || applyLoading}
                          onClick={() => prepareGlobalReplacement(finding)}
                        >
                          Verifica occorrenze nelle playlist <ArrowRightLeft size={15} />
                        </button>
                      )}
                    </div>
                  )}
                </article>
              ))}
            </div>
          ) : !analysisLoading ? (
            <div className="empty-state">
              Nessun risultato per il filtro selezionato. Prova un altro filtro.
            </div>
          ) : null}
        </section>
      )}

      {selectedFinding && selectedAlternative && (
        <section className="workflow-panel optimizer-panel">
          <div className="panel-heading panel-heading-split">
            <div className="panel-heading-copy">
              <h2>3. Propagazione e anteprima</h2>
              <p>
                Sostituzione proposta: <strong>{selectedFinding.sourceTrack.name}</strong> →{" "}
                <strong>{selectedAlternative.track.name}</strong>.
              </p>
            </div>
            <span className="optimizer-confidence optimizer-confidence-high">
              Conferma manuale richiesta
            </span>
          </div>

          <label className="optimizer-global-propagation">
            <input
              type="checkbox"
              checked={globalPropagationEnabled}
              disabled={scanLoading || scanResults.length === 0}
              onChange={(event) => toggleGlobalPropagation(event.target.checked)}
            />
            <span>
              <strong>Applica questa sostituzione a tutte le playlist</strong>
              <small>
                {globalPropagationEnabled
                  ? "Attivo: le corrispondenze esatte per Spotify ID sono selezionate in tutte le playlist modificabili. Le corrispondenze ISRC e relink richiedono selezione manuale."
                  : "Disattivato: sono selezionate solo le corrispondenze esatte nella playlist analizzata. Puoi aggiungere altre playlist manualmente."}
              </small>
            </span>
          </label>

          <div className="optimizer-scan-toolbar">
            <span>
              {scanLoading
                ? "Scansione " + scanProgress.completed + " / " + scanProgress.total + " playlist…"
                : scanResults.length + " playlist con occorrenze trovate"}
            </span>
            <span>{editableOccurrences} occorrenze in playlist modificabili</span>
          </div>

          {scanLoading ? (
            <div className="loading-state"><LoaderCircle className="spin" /> Ricerca globale in corso…</div>
          ) : scanResults.length ? (
            <>
              <div className="optimizer-match-list">
                {scanResults.map((scan) => {
                  const playlistKeys = scan.matches.map(
                    (match) => scan.playlist.id + "::" + match.position
                  );
                  const allSelected =
                    playlistKeys.length > 0 &&
                    playlistKeys.every((key) => selectedOccurrenceKeys.includes(key));
                  return (
                    <article className="optimizer-match-playlist" key={scan.playlist.id}>
                      <div className="optimizer-match-playlist-header">
                        <div>
                          <strong>{scan.playlist.name}</strong>
                          <span>
                            {scan.matches.length} occorrenze ·{" "}
                            {scan.playlist.owner?.id === userId
                              ? "Di tua proprietà"
                              : scan.canEdit
                                ? "Collaborativa · permessi da verificare"
                                : "Sola lettura"}
                          </span>
                        </div>
                        <button
                          type="button"
                          className="text-button"
                          disabled={!scan.canEdit}
                          onClick={() => togglePlaylistOccurrences(scan)}
                        >
                          {allSelected ? "Deseleziona" : "Seleziona tutte"}
                        </button>
                      </div>
                      {scan.matches.map((match) => {
                        const key = scan.playlist.id + "::" + match.position;
                        const checked = selectedOccurrenceKeys.includes(key);
                        return (
                          <label
                            className={"optimizer-match-row" + (!scan.canEdit ? " disabled" : "")}
                            key={key}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={!scan.canEdit}
                              onChange={() => toggleOccurrence(key)}
                            />
                            <span>
                              Posizione {match.position + 1} · {match.track.name}
                            </span>
                            <span className={"optimizer-match-type optimizer-match-" + match.matchType}>
                              {match.matchType === "spotify-id"
                                ? "Spotify ID"
                                : match.matchType === "linked"
                                  ? "Relink Spotify"
                                  : "ISRC · verifica"}
                            </span>
                          </label>
                        );
                      })}
                    </article>
                  );
                })}
              </div>

              {scanErrors.length > 0 && (
                <details className="optimizer-scan-errors">
                  <summary>{scanErrors.length} playlist non analizzate</summary>
                  {scanErrors.map((message) => <p key={message}>{message}</p>)}
                </details>
              )}

              <div className="optimizer-safety-note">
                <ShieldCheck size={17} />
                <span>
                  Le corrispondenze ISRC e quelle rilinkate non sono selezionate in automatico. Spotify documenta la rimozione tramite URI, non per singola posizione: per evitare di eliminare duplicati non selezionati, l'app blocca la modifica se non sono incluse tutte le occorrenze della stessa URI in una playlist.
                </span>
              </div>

              <div className="optimizer-apply-row">
                <strong>{selectedOccurrenceCount} occorrenze selezionate</strong>
                <button
                  type="button"
                  className="primary-button spotify-button"
                  disabled={applyLoading || selectedOccurrenceCount === 0 || !selectedAlternative}
                  onClick={applySelectedReplacements}
                >
                  {applyLoading
                    ? <><LoaderCircle className="spin" size={16} /> Applicazione…</>
                    : "Conferma e applica sostituzioni"}
                </button>
              </div>
            </>
          ) : (
            !scanLoading && (
              <>
                {scanErrors.length > 0 && (
                  <details className="optimizer-scan-errors" open>
                    <summary>{scanErrors.length} playlist non analizzate</summary>
                    {scanErrors.map((message) => <p key={message}>{message}</p>)}
                  </details>
                )}
                <div className="empty-state">
                  Nessuna occorrenza trovata. Verifica gli eventuali errori di lettura o scegli un'altra versione.
                </div>
              </>
            )
          )}

          {operationResults.length > 0 && (
            <div className="optimizer-report">
              <h3>Report operazione</h3>
              {operationResults.map((result, index) => (
                <div
                  className={"optimizer-report-row " + (result.status === "completed" ? "success" : "failure")}
                  key={"playlistId" in result ? result.playlistId : result.playlistName + index}
                >
                  <span>{result.playlistName}</span>
                  <strong>
                    {result.status === "completed"
                      ? result.replacedOccurrences + " sostituzioni verificate"
                      : result.status === "unverified"
                        ? "Verifica non riuscita"
                        : "Non completata"}
                  </strong>
                  <small>{result.detail}</small>
                </div>
              ))}
              <p className="optimizer-report-caveat">
                L'API Spotify non offre una transazione atomica per questa sequenza. In caso di errore durante una playlist, controlla il suo contenuto prima di ripetere l'operazione.
              </p>
            </div>
          )}
        </section>
      )}


      {optimizerOperations.some((operation) => operation.status !== "completed") && (
        <section className="workflow-panel optimizer-history optimizer-operations">
          <details open>
            <summary>
              Operazioni da recuperare ({optimizerOperations.filter((operation) => operation.status !== "completed").length})
            </summary>
            {optimizerOperations
              .filter((operation) => operation.status !== "completed")
              .map((operation) => (
                <div className="optimizer-history-row" key={operation.id}>
                  <span>{formatDateTime(operation.updatedAt)}</span>
                  <strong>
                    {operation.kind === "restore" ? "Ripristino · " : "Sostituzione · "}
                    {operation.playlistName}
                  </strong>
                  <small>
                    Stato: {operation.status} · fase: {operation.phase} · inserimenti confermati: {operation.insertedRunPositions.length}/{operation.plannedRuns.length}
                  </small>
                  {operation.lastError && <small>{operation.lastError}</small>}
                  {operation.status !== "conflict" ? (
                    <button
                      type="button"
                      className="secondary-button optimizer-restore-button"
                      disabled={!api || recoveringOperationId !== null}
                      onClick={() => recoverPendingOperation(operation)}
                    >
                      {recoveringOperationId === operation.id
                        ? <><LoaderCircle className="spin" size={14} /> Verifica e recupero…</>
                        : "Verifica e riprendi in sicurezza"}
                    </button>
                  ) : (
                    <small className="optimizer-operation-conflict">
                      Recupero automatico bloccato: confronta la playlist con il registro prima di intervenire manualmente.
                    </small>
                  )}
                </div>
              ))}
          </details>
        </section>
      )}

      {history.length > 0 && (
        <section className="workflow-panel optimizer-history">
          <details>
            <summary>Cronologia locale delle operazioni ({history.length})</summary>
            {history.map((entry) => (
              <div className="optimizer-history-row" key={entry.createdAt}>
                <span>{formatDateTime(entry.createdAt)}</span>
                <strong>{entry.sourceTitle} → {entry.replacementTitle}</strong>
                <small>
                  {entry.completed} playlist verificate · {entry.occurrences} occorrenze · {entry.failed} problemi
                  {entry.restored ? " · Ripristinata" : ""}
                </small>
                {entry.pendingRestorePlaylistIds?.length ? (
                  <small className="optimizer-operation-conflict">
                    Ripristino parziale per {entry.pendingRestorePlaylistIds.length} playlist: completa il recupero dal registro delle operazioni.
                  </small>
                ) : entry.undoPlans?.length ? (
                  <button
                    type="button"
                    className="secondary-button optimizer-restore-button"
                    disabled={restoringHistoryId !== null}
                    onClick={() => restoreHistoryEntry(entry)}
                  >
                    {restoringHistoryId === entry.createdAt
                      ? <><LoaderCircle className="spin" size={14} /> Ripristino…</>
                      : "Ripristina"}
                  </button>
                ) : (
                  <small>
                    {entry.restored
                      ? "Ripristino completato."
                      : "Ripristino automatico non disponibile per questa operazione."}
                  </small>
                )}
              </div>
            ))}
          </details>
        </section>
      )}

      {showAnalysisModal && runMetrics && (
        <div className="optimizer-modal-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget) setShowAnalysisModal(false);
        }}>
          <section className="optimizer-analysis-modal" role="dialog" aria-modal="true" aria-labelledby="optimizer-analysis-title">
            <div className="optimizer-analysis-modal-header">
              <div>
                <span className="eyebrow">REPORT DI ESECUZIONE</span>
                <h2 id="optimizer-analysis-title">Metriche della run</h2>
                <p>{analysisPlaylist?.name || "Playlist"} · profondità ricerca {runMetrics.searchDepth}</p>
              </div>
              <button type="button" className="secondary-button" onClick={() => setShowAnalysisModal(false)} aria-label="Chiudi analisi">Chiudi</button>
            </div>
            <div className="optimizer-analysis-modal-grid">
              <article className="optimizer-analysis-stat optimizer-analysis-stat-primary"><span>Tempo totale</span><strong>{formatElapsed(runMetrics.elapsedMs)}</strong><small>Tempo wall-clock, inclusi attese e pacing</small></article>
              <article className="optimizer-analysis-stat optimizer-analysis-stat-primary"><span>Richieste Spotify</span><strong>{runMetrics.requests.toLocaleString("it-IT")}</strong><small>{runMetrics.searchRequests} search · {runMetrics.requests - runMetrics.searchRequests} altre</small></article>
              <article className="optimizer-analysis-stat"><span>Tracce playlist</span><strong>{runMetrics.playlistItems.toLocaleString("it-IT")}</strong><small>{runMetrics.uniqueTracks} ID unici</small></article>
              <article className="optimizer-analysis-stat"><span>Tracce elaborate</span><strong>{runMetrics.processedTracks.toLocaleString("it-IT")}</strong><small>{Math.max(0, runMetrics.uniqueTracks - runMetrics.processedTracks)} non elaborate in questa run</small></article>
              <article className="optimizer-analysis-stat"><span>Cache hit</span><strong>{runMetrics.cachedTracks.toLocaleString("it-IT")}</strong><small>{runMetrics.processedTracks ? `${(runMetrics.cachedTracks / runMetrics.processedTracks * 100).toFixed(1)}% delle elaborate` : "—"}</small></article>
              <article className="optimizer-analysis-stat"><span>Throughput</span><strong>{runMetrics.elapsedMs > 0 ? (runMetrics.processedTracks / (runMetrics.elapsedMs / 60000)).toFixed(1) : "—"}</strong><small>tracce elaborate / minuto</small></article>
              <article className="optimizer-analysis-stat"><span>Richieste per traccia</span><strong>{runMetrics.processedTracks ? (runMetrics.requests / runMetrics.processedTracks).toFixed(2) : "—"}</strong><small>media sull'intera run</small></article>
              <article className="optimizer-analysis-stat"><span>Tempo per richiesta</span><strong>{runMetrics.requests ? `${(runMetrics.elapsedMs / runMetrics.requests / 1000).toFixed(2)} s` : "—"}</strong><small>tempo run / richieste, non latenza HTTP</small></article>
              <article className="optimizer-analysis-stat"><span>Pagine di ricerca</span><strong>{runMetrics.searchPages}</strong><small>{runMetrics.processedTracks - runMetrics.cachedTracks > 0 ? (runMetrics.searchPages / (runMetrics.processedTracks - runMetrics.cachedTracks)).toFixed(2) : "0.00"} per traccia non in cache</small></article>
              <article className="optimizer-analysis-stat"><span>Alternative individuate</span><strong>{runMetrics.alternatives}</strong><small>{runMetrics.recommendations} raccomandazioni</small></article>
              <article className="optimizer-analysis-stat"><span>Affidabilità alta / media / bassa</span><strong>{runMetrics.highConfidence} / {runMetrics.mediumConfidence} / {runMetrics.lowConfidence}</strong><small>classificazione delle tracce elaborate</small></article>
              <article className="optimizer-analysis-stat"><span>Blocchi completati</span><strong>{runMetrics.batchesCompleted} / {runMetrics.batchesTotal}</strong><small>batch da 100 tracce al massimo</small></article>
            </div>
            <div className="optimizer-analysis-modal-section">
              <h3>Qualità e anomalie</h3>
              <div className="optimizer-analysis-detail-grid">
                <span>Ricerche fallite <strong>{runMetrics.failedSearches}</strong></span>
                <span>Ricerche troncate <strong>{runMetrics.truncatedSearches}</strong></span>
                <span>Checkpoint non salvati <strong>{runMetrics.checkpointFailures}</strong></span>
                <span>Retry <strong>{runMetrics.retries}</strong></span>
                <span>Risposte HTTP 429 <strong>{runMetrics.rateLimitResponses}</strong></span>
                <span>Risposte quota superata <strong>{runMetrics.quotaExceededResponses}</strong></span>
              </div>
            </div>
            <p className="optimizer-analysis-modal-note">Le medie sono calcolate sui dati effettivamente osservati in questa run. Le richieste includono la lettura iniziale della playlist; il tempo per richiesta è un rapporto sul tempo totale e non misura la latenza isolata delle chiamate.</p>
          </section>
        </div>
      )}

      <p className="optimizer-attribution">
        Metadati e collegamenti del catalogo forniti da Spotify. Le versioni alternative sono suggerimenti, non equivalenze garantite salvo corrispondenza ISRC.
      </p>
    </div>
  );
}
