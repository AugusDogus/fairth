import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  ActivityIndicator,
  Alert,
  BackHandler,
  Linking,
  PermissionsAndroid,
  Platform,
  Pressable,
  StatusBar,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useShareIntent } from "expo-share-intent";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import {
  initialWindowMetrics,
  SafeAreaProvider,
  SafeAreaView,
} from "react-native-safe-area-context";
import * as MediaLibrary from "expo-media-library/legacy";
import type { BackgroundUploadEntry } from "./modules/fairth-background-upload";
import { getToken, saveToken } from "./src/credentials";
import { initializeDatabase, loadSettings, saveSettings } from "./src/database";
import {
  beginEnrollment,
  completeEnrollment,
  pairedSettings,
  parsePairingScan,
  type EnrollmentChallenge,
  type EnrollmentResult,
} from "./src/enrollment";
import { enqueueSharedImages, hasMediaAccess, requestMediaAccess } from "./src/media";
import { loadApplianceProgress } from "./src/progress";
import { ScannerScreen } from "./src/scanner-screen";
import { sharedImages } from "./src/shared-media";
import {
  ConnectScreen,
  HomeScreen,
  LoadingScreen,
  PairingScreen,
  PermissionScreen,
  PreferencesScreen,
  type ConnectionState,
  type UploadCounts,
} from "./src/screens";
import { checkUploadConnection, configureBackgroundSync, retryUpload, syncCycle, uploadHistory, uploadStatus } from "./src/sync";
import type { SyncSettings } from "./src/types";
import { defaultSettings } from "./src/types";
import { retryAndReload, type UploadHistoryPage } from "./src/upload-history";
import { UploadHistoryScreen } from "./src/upload-history-screen";

type HomeAppScreen = Readonly<{
  kind: "home";
  busy: boolean;
  connection: ConnectionState;
  counts: UploadCounts;
  notice: string | null;
}>;

/** Screens that can start pairing, and that cancelling returns to. */
type PairingOrigin =
  | Readonly<{ kind: "connect"; busy: boolean; error: string | null }>
  | Readonly<{ kind: "permission"; busy: boolean; error: string | null }>
  | Readonly<{ kind: "preferences"; busy: boolean; error: string | null }>
  | HomeAppScreen;

type PairingLink = Readonly<{ source: "launch" | "event"; url: string }>;

type AppScreen =
  | Readonly<{ kind: "loading" }>
  | Readonly<{ kind: "scanner"; busy: boolean; error: string | null }>
  | Readonly<{ kind: "pairing"; challenge: EnrollmentChallenge; error: string | null }>
  | PairingOrigin;

const connectScreen = { kind: "connect", busy: false, error: null } as const;

// Android returns the same launch link again whenever CompanionApp remounts, even in a new activity.
// Only a successful pairing retires it, so a failed or cancelled link can be opened again.
let handledPairingUrl: string | null = null;

type HistoryRetryState =
  | Readonly<{ kind: "idle" }>
  | Readonly<{ kind: "running"; id: string }>
  | Readonly<{ kind: "failed"; message: string }>;

type HistoryPaginationState =
  | Readonly<{ kind: "idle" }>
  | Readonly<{ kind: "loading" }>
  | Readonly<{ kind: "failed"; message: string }>;

type HistoryView =
  | Readonly<{ kind: "closed" }>
  | Readonly<{ kind: "loading" }>
  | Readonly<{ kind: "load-error"; message: string }>
  | Readonly<{
      kind: "ready";
      entries: readonly BackgroundUploadEntry[];
      hasMore: boolean;
      pagination: HistoryPaginationState;
      retry: HistoryRetryState;
    }>;

const HISTORY_PAGE_SIZE = 50;

async function loadHistoryPage(offset: number): Promise<UploadHistoryPage> {
  const page = await uploadHistory(HISTORY_PAGE_SIZE + 1, offset);
  return {
    entries: page.slice(0, HISTORY_PAGE_SIZE),
    hasMore: page.length > HISTORY_PAGE_SIZE,
  };
}

function message(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim().length > 0 ? error.message : fallback;
}

function enrollmentEndpoints(settings: SyncSettings): readonly string[] {
  const candidates = [settings.primaryEndpoint, defaultSettings.primaryEndpoint];
  return [...new Set(candidates.map((value) => value.trim()).filter((value) => value.length > 0))];
}

async function beginAvailableEnrollment(settings: SyncSettings): Promise<EnrollmentChallenge> {
  for (const endpoint of enrollmentEndpoints(settings)) {
    try {
      return await beginEnrollment(endpoint);
    } catch {
      // Try the next configured route to the same Fairth appliance.
    }
  }
  throw new Error("Fairth could not reach your appliance. Connect this phone to Tailscale or your home Wi-Fi, then try again.");
}

async function counts(settings: SyncSettings): Promise<UploadCounts> {
  const [status, token] = await Promise.all([uploadStatus(), getToken()]);
  const appliance = token === undefined
    ? { kind: "unauthorized" } as const
    : await loadApplianceProgress(settings, token);
  return {
    eligible: status.eligible,
    pending: status.pending,
    retry: status.retry,
    uploaded: status.uploaded,
    appliance,
  };
}

// Home appears with phone-local counts; its polling fills in the network state.
async function initialHome(): Promise<HomeAppScreen> {
  const { eligible, pending, retry, uploaded } = await uploadStatus();
  return {
    kind: "home",
    busy: false,
    connection: "checking",
    counts: { eligible, pending, retry, uploaded, appliance: { kind: "checking" } },
    notice: null,
  };
}

async function notificationPermission(): Promise<boolean> {
  if (Platform.OS !== "android" || Number(Platform.Version) < 33) return true;
  const permission = PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS;
  if (await PermissionsAndroid.check(permission)) return true;
  return await PermissionsAndroid.request(permission) === PermissionsAndroid.RESULTS.GRANTED;
}

async function connectionState(): Promise<ConnectionState> {
  try {
    return await checkUploadConnection() ? "connected" : "offline";
  } catch {
    return "offline";
  }
}

function idlePairingOrigin(screen: AppScreen): PairingOrigin | null {
  switch (screen.kind) {
    case "connect":
    case "permission":
    case "preferences":
    case "home":
      return screen.busy ? null : screen;
    case "loading":
    case "scanner":
    case "pairing":
      return null;
  }
}

function AppFrame({ children, dark = false }: Readonly<{ children: ReactNode; dark?: boolean }>) {
  const backgroundColor = dark ? "#0B1220" : "#F4F6FA";
  return (
    <>
      <StatusBar backgroundColor={backgroundColor} barStyle={dark ? "light-content" : "dark-content"} />
      <SafeAreaView style={{ backgroundColor, flex: 1 }}>{children}</SafeAreaView>
    </>
  );
}

function CompanionApp() {
  const [pendingPairingLink, setPendingPairingLink] = useState<PairingLink | null>(null);
  const [settings, setSettings] = useState<SyncSettings>(defaultSettings);
  const [screen, setScreen] = useState<AppScreen>({ kind: "loading" });
  const [historyView, setHistoryView] = useState<HistoryView>({ kind: "closed" });
  const historyPageLoading = useRef(false);
  const launchUrl = useRef<string | null>(null);
  const pairingAttempt = useRef(0);
  const pairingOrigin = useRef<PairingOrigin>(connectScreen);
  const showingHistory = historyView.kind !== "closed";
  const pairingLinkOrigin = idlePairingOrigin(screen);

  useEffect(() => {
    let active = true;
    void Linking.getInitialURL().then((url) => {
      if (!active) return;
      launchUrl.current = url;
      if (url !== null && url !== handledPairingUrl) setPendingPairingLink({ source: "launch", url });
    });
    const subscription = Linking.addEventListener("url", ({ url }) => setPendingPairingLink({ source: "event", url }));
    return () => {
      active = false;
      subscription.remove();
    };
  }, []);

  useEffect(() => {
    if (pendingPairingLink === null || pairingLinkOrigin === null) return;
    setPendingPairingLink(null);
    void openPairingLink(pendingPairingLink, pairingLinkOrigin);
  }, [pendingPairingLink, pairingLinkOrigin === null]);

  useEffect(() => {
    if (screen.kind !== "scanner" && screen.kind !== "pairing") return undefined;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      cancelPairing();
      return true;
    });
    return () => subscription.remove();
  }, [screen.kind]);

  useEffect(() => {
    let mounted = true;
    void (async () => {
      try {
        await initializeDatabase();
        const [savedSettings, savedToken, mediaGranted] = await Promise.all([
          loadSettings(),
          getToken(),
          hasMediaAccess(),
        ]);
        if (!mounted) return;
        setSettings(savedSettings);
        if (savedToken === undefined) {
          setScreen({ kind: "connect", busy: false, error: null });
          return;
        }
        if (!mediaGranted) {
          setScreen({ kind: "permission", busy: false, error: null });
          return;
        }
        if (!savedSettings.automaticSync) {
          setScreen({ kind: "preferences", busy: false, error: null });
          return;
        }
        await syncCycle(savedSettings);
        const home = await initialHome();
        if (!mounted) return;
        setScreen(home);
        void showNotificationNotice();
      } catch (error) {
        if (mounted) {
          setScreen({
            kind: "connect",
            busy: false,
            error: message(error, "Fairth could not finish starting. Try again."),
          });
        }
      }
    })();
    return () => {
      mounted = false;
      pairingAttempt.current += 1;
    };
  }, []);

  useEffect(() => {
    if (screen.kind !== "home") return undefined;
    let active = true;
    let refreshingCounts = false;
    let refreshingConnection = false;
    const refreshCounts = async () => {
      if (refreshingCounts) return;
      refreshingCounts = true;
      try {
        const nextCounts = await counts(settings);
        if (active) {
          setScreen((current) => current.kind === "home" ? { ...current, counts: nextCounts } : current);
        }
      } finally {
        refreshingCounts = false;
      }
    };
    const refreshConnection = async () => {
      if (refreshingConnection) return;
      refreshingConnection = true;
      const connection = await connectionState();
      if (active) {
        setScreen((current) => current.kind === "home" ? { ...current, connection } : current);
      }
      refreshingConnection = false;
    };
    void refreshCounts();
    void refreshConnection();
    const countsTimer = setInterval(() => void refreshCounts(), 2_000);
    const connectionTimer = setInterval(() => void refreshConnection(), 15_000);
    return () => {
      active = false;
      clearInterval(countsTimer);
      clearInterval(connectionTimer);
    };
  }, [screen.kind, settings]);

  useEffect(() => {
    if (!showingHistory) return undefined;
    const closeHistory = (): boolean => {
      setHistoryView({ kind: "closed" });
      return true;
    };
    const subscription = BackHandler.addEventListener("hardwareBackPress", closeHistory);
    return () => subscription.remove();
  }, [showingHistory]);

  useEffect(() => {
    if (!showingHistory) return undefined;
    void refreshHistory();
    return undefined;
  }, [showingHistory]);

  useEffect(() => {
    if (!settings.automaticSync || screen.kind !== "home") return undefined;
    const subscription = MediaLibrary.addListener(() => {
      void syncCycle(settings).catch((error: unknown) => {
        setScreen((current) => current.kind === "home"
          ? { ...current, notice: message(error, "Android could not schedule the new media.") }
          : current);
      });
    });
    return () => subscription.remove();
  }, [screen.kind, settings]);

  async function showNotificationNotice(): Promise<void> {
    let notice: string;
    try {
      if (await notificationPermission()) return;
      notice = "Background backup can run, but Android is hiding its upload notification. Enable Fairth notifications in Android settings to see it.";
    } catch (error) {
      notice = message(error, "Fairth could not check whether Android shows its upload notification. Backup is still on.");
    }
    setScreen((current) => current.kind === "home" && current.notice === null ? { ...current, notice } : current);
  }

  async function openPairingLink(link: PairingLink, origin: PairingOrigin): Promise<void> {
    // Any website or app can open a pairing link, so a paired phone must confirm it.
    // If the session cannot be read, assume the phone is paired.
    const paired = await getToken().then((token) => token !== undefined, () => true);
    if (!paired) {
      openScanner(origin);
      await scanPairing(link.url);
      return;
    }
    const parsed = parsePairingScan(link.url);
    if (!parsed.ok) {
      // Android can replay an old launch link when it restores the app.
      if (link.source === "event") Alert.alert("Could not use that pairing link", parsed.message);
      return;
    }
    Alert.alert(
      "Pair this phone again?",
      `This phone is already paired. If you continue, it will send its photos and videos to ${parsed.redemption.baseUrl}. Only continue if you created this pairing code.`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Pair",
          onPress: () => {
            openScanner(origin);
            void scanPairing(link.url);
          },
        },
      ],
    );
  }

  function openScanner(origin: PairingOrigin): void {
    pairingOrigin.current = origin;
    setHistoryView({ kind: "closed" });
    setScreen({ kind: "scanner", busy: false, error: null });
  }

  async function savePairing(token: string, baseUrl: string): Promise<void> {
    await saveToken(token);
    const nextSettings = pairedSettings(settings, baseUrl);
    await saveSettings(nextSettings);
    handledPairingUrl = launchUrl.current;
    setSettings(nextSettings);
    setPendingPairingLink(null);
    if (pairingOrigin.current.kind !== "home") {
      setScreen({ kind: "permission", busy: false, error: null });
      return;
    }
    let notice: string | null = null;
    try {
      await syncCycle(nextSettings);
    } catch (error) {
      notice = message(error, "This phone is paired, but Android could not restart the backup. Close and reopen Fairth to try again.");
    }
    setScreen({
      ...pairingOrigin.current,
      connection: "checking",
      counts: { ...pairingOrigin.current.counts, appliance: { kind: "checking" } },
      notice,
    });
  }

  async function finishEnrollment(challenge: EnrollmentChallenge, attempt: number): Promise<void> {
    let result: EnrollmentResult;
    try {
      result = await completeEnrollment(challenge, settings.deviceId, {
        isActive: () => pairingAttempt.current === attempt,
      });
    } catch (error) {
      if (pairingAttempt.current === attempt) {
        setScreen({
          kind: "pairing",
          challenge,
          error: message(error, "Fairth lost the connection while waiting for approval. Get a new code and try again."),
        });
      }
      return;
    }
    if (pairingAttempt.current !== attempt) return;
    if (!result.ok) {
      setScreen({ kind: "pairing", challenge, error: result.message });
      return;
    }
    try {
      await savePairing(result.token, challenge.baseUrl);
    } catch (error) {
      setScreen({
        kind: "pairing",
        challenge,
        error: message(error, "This phone was approved, but Fairth could not save its session. Try again."),
      });
    }
  }

  async function startPairing(): Promise<void> {
    pairingAttempt.current += 1;
    const attempt = pairingAttempt.current;
    pairingOrigin.current = connectScreen;
    setScreen({ kind: "connect", busy: true, error: null });
    try {
      const challenge = await beginAvailableEnrollment(settings);
      setScreen({ kind: "pairing", challenge, error: null });
      void finishEnrollment(challenge, attempt);
    } catch (error) {
      setScreen({ kind: "connect", busy: false, error: message(error, "Fairth could not start pairing. Try again.") });
    }
  }

  async function scanPairing(value: string): Promise<void> {
    const parsed = parsePairingScan(value);
    if (!parsed.ok) {
      setScreen({ kind: "scanner", busy: false, error: parsed.message });
      return;
    }
    pairingAttempt.current += 1;
    const attempt = pairingAttempt.current;
    setScreen({ kind: "scanner", busy: true, error: null });
    let result: EnrollmentResult;
    try {
      result = await completeEnrollment(parsed.redemption, settings.deviceId, {
        isActive: () => pairingAttempt.current === attempt,
      });
    } catch (error) {
      if (pairingAttempt.current === attempt) {
        setScreen({
          kind: "scanner",
          busy: false,
          error: message(error, "Fairth lost the connection while pairing. Create a new QR code and try again."),
        });
      }
      return;
    }
    if (pairingAttempt.current !== attempt) return;
    if (!result.ok) {
      setScreen({ kind: "scanner", busy: false, error: result.message });
      return;
    }
    try {
      await savePairing(result.token, parsed.redemption.baseUrl);
    } catch (error) {
      setScreen({
        kind: "scanner",
        busy: false,
        error: message(error, "This phone was paired, but Fairth could not save its session. Create a new QR code and try again."),
      });
    }
  }

  function cancelPairing(): void {
    pairingAttempt.current += 1;
    setScreen(pairingOrigin.current);
  }

  async function openApproval(): Promise<void> {
    if (screen.kind !== "pairing") return;
    try {
      await Linking.openURL(screen.challenge.verificationUriComplete);
    } catch (error) {
      setScreen({ ...screen, error: message(error, "Android could not open the approval page. Try again.") });
    }
  }

  async function allowPhotos(): Promise<void> {
    setScreen({ kind: "permission", busy: true, error: null });
    try {
      const granted = await requestMediaAccess();
      setScreen(granted
        ? { kind: "preferences", busy: false, error: null }
        : {
            kind: "permission",
            busy: false,
            error: "Photo access is still off. Choose the photos and videos Fairth should back up.",
          });
    } catch (error) {
      setScreen({
        kind: "permission",
        busy: false,
        error: message(error, "Android could not open photo permissions. Try again."),
      });
    }
  }

  function setMobileData(enabled: boolean): void {
    setSettings((current) => ({ ...current, wifiOnly: !enabled }));
  }

  async function startBackup(): Promise<void> {
    setScreen({ kind: "preferences", busy: true, error: null });
    const nextSettings: SyncSettings = {
      ...settings,
      albumIds: [],
      automaticSync: true,
      chargingOnly: false,
      windowEnd: 24,
      windowStart: 0,
    };
    try {
      await saveSettings(nextSettings);
      await syncCycle(nextSettings);
      const home = await initialHome();
      setSettings(nextSettings);
      setScreen(home);
      void showNotificationNotice();
    } catch (error) {
      setScreen({
        kind: "preferences",
        busy: false,
        error: message(error, "Fairth could not turn on automatic backup. Try again."),
      });
    }
  }

  async function changeHomeMobileData(enabled: boolean): Promise<void> {
    if (screen.kind !== "home") return;
    const previousSettings = settings;
    const nextSettings = { ...settings, wifiOnly: !enabled };
    setSettings(nextSettings);
    try {
      await saveSettings(nextSettings);
      await configureBackgroundSync(nextSettings);
      setScreen((current) => current.kind === "home" ? { ...current, notice: null } : current);
    } catch (error) {
      setSettings(previousSettings);
      setScreen((current) => current.kind === "home"
        ? { ...current, notice: message(error, "Fairth could not save that setting. Try again.") }
        : current);
    }
  }

  async function refreshHistory(): Promise<void> {
    try {
      const page = await loadHistoryPage(0);
      setHistoryView((current) => {
        if (current.kind === "closed") return current;
        const retry = current.kind === "ready" ? current.retry : { kind: "idle" } as const;
        return { kind: "ready", entries: page.entries, hasMore: page.hasMore, pagination: { kind: "idle" }, retry };
      });
    } catch (error) {
      setHistoryView((current) => current.kind === "loading"
        ? { kind: "load-error", message: message(error, "Fairth could not read the upload queue. Try again.") }
        : current);
    }
  }

  async function loadMoreHistory(): Promise<void> {
    if (historyView.kind !== "ready" || !historyView.hasMore || historyPageLoading.current) return;
    historyPageLoading.current = true;
    const offset = historyView.entries.length;
    setHistoryView({ ...historyView, pagination: { kind: "loading" } });
    try {
      const page = await loadHistoryPage(offset);
      setHistoryView((current) => {
        if (current.kind !== "ready" || current.entries.length !== offset) return current;
        const knownIds = new Set(current.entries.map((entry) => entry.id));
        const additions = page.entries.filter((entry) => !knownIds.has(entry.id));
        return {
          ...current,
          entries: [...current.entries, ...additions],
          hasMore: page.hasMore,
          pagination: { kind: "idle" },
        };
      });
    } catch (error) {
      setHistoryView((current) => current.kind === "ready"
        ? { ...current, pagination: { kind: "failed", message: message(error, "Fairth could not load more uploads. Try again.") } }
        : current);
    } finally {
      historyPageLoading.current = false;
    }
  }

  async function retryHistoryUpload(id: string): Promise<void> {
    if (historyView.kind !== "ready") return;
    setHistoryView({ ...historyView, retry: { kind: "running", id } });
    try {
      const result = await retryAndReload(() => retryUpload(id), () => loadHistoryPage(0));
      const retry: HistoryRetryState = result.error === null
        ? { kind: "idle" }
        : { kind: "failed", message: result.error };
      setHistoryView((current) => {
        if (current.kind !== "ready") return current;
        if (result.kind === "stale") return { ...current, retry };
        return {
          kind: "ready",
          entries: result.page.entries,
          hasMore: result.page.hasMore,
          pagination: { kind: "idle" },
          retry,
        };
      });
    } catch (error) {
      setHistoryView((current) => current.kind === "ready"
        ? { ...current, retry: { kind: "failed", message: message(error, "Fairth could not retry that upload. Try again.") } }
        : current);
    }
  }

  if (screen.kind === "loading") return <AppFrame><LoadingScreen /></AppFrame>;
  if (screen.kind === "connect") {
    return (
      <AppFrame>
        <ConnectScreen
          busy={screen.busy}
          error={screen.error}
          onManualPairing={() => void startPairing()}
          onScan={() => openScanner(connectScreen)}
        />
      </AppFrame>
    );
  }
  if (screen.kind === "scanner") {
    return (
      <AppFrame dark>
        <ScannerScreen
          busy={screen.busy}
          error={screen.error}
          onCancel={cancelPairing}
          onScan={(value) => void scanPairing(value)}
        />
      </AppFrame>
    );
  }
  if (screen.kind === "pairing") {
    return (
      <AppFrame>
        <PairingScreen
          code={screen.challenge.userCode}
          error={screen.error}
          onCancel={cancelPairing}
          onOpenApproval={() => void openApproval()}
          onRetry={() => void startPairing()}
        />
      </AppFrame>
    );
  }
  if (screen.kind === "permission") {
    return <AppFrame><PermissionScreen busy={screen.busy} error={screen.error} onAllow={() => void allowPhotos()} /></AppFrame>;
  }
  if (screen.kind === "preferences") {
    return (
      <AppFrame>
        <PreferencesScreen
          busy={screen.busy}
          error={screen.error}
          onChangeMobileData={setMobileData}
          onStart={() => void startBackup()}
          useMobileData={!settings.wifiOnly}
        />
      </AppFrame>
    );
  }
  if (historyView.kind !== "closed") {
    const entries = historyView.kind === "ready" ? historyView.entries : [];
    const pagination = historyView.kind === "ready" ? historyView.pagination : { kind: "idle" } as const;
    const retry = historyView.kind === "ready" ? historyView.retry : { kind: "idle" } as const;
    return (
      <AppFrame>
        <UploadHistoryScreen
          actionError={retry.kind === "failed" ? retry.message : null}
          entries={entries}
          loadError={historyView.kind === "load-error" ? historyView.message : null}
          loadMoreError={pagination.kind === "failed" ? pagination.message : null}
          loading={historyView.kind === "loading"}
          loadingMore={pagination.kind === "loading"}
          onBack={() => setHistoryView({ kind: "closed" })}
          onReload={() => {
            setHistoryView({ kind: "loading" });
            void refreshHistory();
          }}
          onLoadMore={() => void loadMoreHistory()}
          onRetry={(id) => void retryHistoryUpload(id)}
          retryingId={retry.kind === "running" ? retry.id : null}
        />
      </AppFrame>
    );
  }
  return (
    <AppFrame>
      <HomeScreen
        connection={screen.connection}
        counts={screen.counts}
        notice={screen.notice}
        onChangeMobileData={(enabled) => void changeHomeMobileData(enabled)}
        onOpenHistory={() => setHistoryView({ kind: "loading" })}
        onPairAgain={() => openScanner(screen)}
        useMobileData={!settings.wifiOnly}
      />
    </AppFrame>
  );
}

type ShareReceiverProps = Readonly<{
  files: ReturnType<typeof sharedImages>;
  reset: () => void;
  shareError: string | null;
}>;

type ShareReceiverState =
  | Readonly<{ kind: "working"; message: string }>
  | Readonly<{ kind: "error"; message: string }>;

function ShareReceiver({ files, reset, shareError }: ShareReceiverProps) {
  const processed = useRef<string | undefined>(undefined);
  const [state, setState] = useState<ShareReceiverState>({
    kind: "working",
    message: "Preparing shared photos…",
  });

  useEffect(() => {
    if (shareError !== null) {
      setState({ kind: "error", message: `Fairth could not read the shared photos: ${shareError}` });
      return;
    }
    if (files.length === 0) {
      setState({
        kind: "error",
        message: "Fairth did not receive a readable photo. Your existing queue is unchanged.",
      });
      return;
    }
    const signature = files.map((file) => `${file.path}\u0000${file.size ?? ""}`).join("\u0001");
    if (processed.current === signature) return;
    processed.current = signature;

    void (async () => {
      try {
        setState({
          kind: "working",
          message: `Queueing ${files.length} shared photo${files.length === 1 ? "" : "s"}…`,
        });
        const queued = await enqueueSharedImages(files);
        if (queued === 0) {
          setState({
            kind: "error",
            message: "Fairth could not add the shared photos. Your existing queue is unchanged.",
          });
          return;
        }
        reset();
        BackHandler.exitApp();
      } catch (error) {
        setState({
          kind: "error",
          message: message(
            error,
            "Fairth could not queue the shared photos. Your existing queue is unchanged.",
          ),
        });
      }
    })();
  }, [files, reset, shareError]);

  return (
    <AppFrame>
      <View style={styles.shareReceiver}>
        {state.kind === "working" ? <ActivityIndicator color="#3157E8" size="large" /> : null}
        <Text style={styles.shareMessage}>{state.message}</Text>
        {state.kind === "error" ? (
          <Pressable accessibilityRole="button" onPress={reset} style={styles.shareButton}>
            <Text style={styles.shareButtonText}>Open Fairth</Text>
          </Pressable>
        ) : null}
      </View>
    </AppFrame>
  );
}

const styles = StyleSheet.create({
  shareButton: {
    alignItems: "center",
    alignSelf: "stretch",
    backgroundColor: "#3157E8",
    borderRadius: 16,
    height: 56,
    justifyContent: "center",
    marginTop: 28,
  },
  shareButtonText: {
    color: "#FFFFFF",
    fontSize: 16,
    fontWeight: "800",
  },
  shareMessage: {
    color: "#64748B",
    fontSize: 16,
    lineHeight: 24,
    marginTop: 20,
    textAlign: "center",
  },
  shareReceiver: {
    alignItems: "center",
    flex: 1,
    justifyContent: "center",
    paddingHorizontal: 32,
  },
});

export default function App() {
  const share = useShareIntent({ resetOnBackground: false });
  const receivedFiles = sharedImages(share.shareIntent.files);

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider initialMetrics={initialWindowMetrics}>
        {share.hasShareIntent || share.error !== null ? (
          <ShareReceiver files={receivedFiles} reset={share.resetShareIntent} shareError={share.error} />
        ) : (
          <CompanionApp />
        )}
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}
