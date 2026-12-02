import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import {
  Building2,
  UserCircle,
  Users as UsersIcon,
  SlidersHorizontal,
  CreditCard,
  Bell,
  DatabaseBackup,
  Sparkles,
  HardDrive,
  Grid3x3,
  Palette,
  Lock,
  Monitor,
  Wallet,
  Mail,
  Webhook,
} from "lucide-react";
import { PageHeader } from "../../components/ui";
import CoinMark from "../../components/CoinMark";
import { SettingsPanel } from "../../components/SettingsLayout";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "../../components/Tabs";
import { cloudConfigured } from "../../lib/supabase";
import { cn } from "../../lib/format";
const CompanyDetails = lazy(() => import("./CompanyDetails"));
const AccountProfile = lazy(() => import("./AccountProfile"));
const AiSettings = lazy(() => import("../../components/AiSettings"));
const UsersRoles = lazy(() => import("./UsersRoles"));
const PlanDevices = lazy(() => import("./PlanDevices"));
const SecurityPanel = lazy(() => import("./SecurityPanel"));
const ChangePasswordModal = lazy(() => import("./SecurityPanel").then(module => ({default:module.ChangePasswordModal})));
const AppsManager = lazy(() => import("./AppsManager"));
const AppearancePanel = lazy(() => import("./AppearancePanel"));
const PreferencesPanel = lazy(() => import("./PreferencesPanel"));
const NotificationsPanel = lazy(() => import("./NotificationsPanel"));
const BillingPanel = lazy(() => import("./BillingPanel"));
const AiCreditsPanel = lazy(() => import("./AiCreditsPanel"));
const BackupPanel = lazy(() => import("./BackupPanel"));
const DataModePanel = lazy(() => import("./DataModePanel"));
const EmailConnection = lazy(() => import("../../components/EmailConnection"));
const WebhooksPanel = lazy(() => import("./WebhooksPanel"));

type Section =
  | "company"
  | "account"
  | "users"
  | "teams"
  | "apps"
  | "appearance"
  | "preferences"
  | "billing"
  | "credits"
  | "security"
  | "notifications"
  | "backup"
  | "datamode"
  | "devices"
  | "ai"
  | "email"
  | "webhooks"
  | "license";

const ALL_NAV: { id: Section; label: string; icon: typeof Building2 }[] = [
  { id: "company", label: "Company details", icon: Building2 },
  { id: "account", label: "Account & profile", icon: UserCircle },
  { id: "ai", label: "AI assistant", icon: Sparkles },
  { id: "email", label: "Email", icon: Mail },
  { id: "credits", label: "Coin wallet", icon: Wallet },
  { id: "teams", label: "Teams", icon: UsersIcon },
  { id: "apps", label: "Apps & modules", icon: Grid3x3 },
  { id: "webhooks", label: "Webhooks", icon: Webhook },
  { id: "appearance", label: "Appearance", icon: Palette },
  { id: "preferences", label: "Preferences", icon: SlidersHorizontal },
  { id: "billing", label: "Billing & subscription", icon: CreditCard },
  { id: "devices", label: "Devices", icon: Monitor },
  { id: "security", label: "Security", icon: Lock },
  { id: "notifications", label: "Notifications", icon: Bell },
  { id: "backup", label: "Backup & restore", icon: DatabaseBackup },
  { id: "datamode", label: "Data & storage", icon: HardDrive },
];

// Offline edition has no cloud account/org/billing — hide those tabs so the
// user never lands on a panel of dead/erroring controls.
const CLOUD_ONLY = new Set<Section>(["teams", "billing", "devices", "security", "webhooks"]);
const NAV = ALL_NAV.filter((n) => cloudConfigured || !CLOUD_ONLY.has(n.id));

export default function Settings() {
  const [params, setParams] = useSearchParams();
  const requested = (params.get("section") ?? "") as Section;
  const legacyTarget = params.has("checkout") ? "billing" : "devices";
  const target = requested === "license" ? legacyTarget : requested === "users" ? "teams" : requested;
  const section = NAV.some((n) => n.id === target) ? target : "company";
  useEffect(() => {
    if (requested !== "license" && requested !== "users") return;
    const next = new URLSearchParams(params);
    next.set("section", section);
    if (requested === "license" && next.has("checkout")) next.set("plan", "ultra");
    setParams(next, { replace: true });
  }, [requested, params, setParams, section]);
  const activeTab = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    activeTab.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [section]);
  const [pwOpen, setPwOpen] = useState(false);
  const visitedRef = useRef<Set<Section>>(new Set([section]));

  return (
    <div className="pb-10">
      <PageHeader
        title="Settings"
        subtitle="Manage your workspace, company profile and preferences"
      />

      <Tabs value={section} onValueChange={(id) => setParams({ section: id })}>
        <div className="mb-5 min-w-0 overflow-x-auto rounded-xl border border-border bg-card p-1.5">
          <TabsList
            aria-label="Settings sections"
            className="flex w-max min-w-full gap-1 border-0 md:w-full md:flex-wrap"
          >
            {NAV.map(({ id, label, icon: Icon }) => {
              const isActive = section === id;
              return (
                <TabsTrigger
                  key={id}
                  ref={isActive ? activeTab : undefined}
                  value={id}
                  className={cn(
                    "min-h-10 shrink-0 whitespace-nowrap rounded-full px-3 text-[13px] font-medium",
                    "text-muted-foreground hover:bg-hover data-[state=active]:bg-foreground data-[state=active]:text-background data-[state=active]:after:hidden"
                  )}
                >
                  {id === "credits" ? (
                    <CoinMark />
                  ) : (
                    <Icon
                      className={cn("h-3.5 w-3.5 shrink-0", isActive && "text-background")}
                      strokeWidth={1.75}
                    />
                  )}
                  <span>{label}</span>
                </TabsTrigger>
              );
            })}
          </TabsList>
        </div>

        <div className="min-w-0">
          {(() => {
            // Keep visited panels mounted but hidden — a user who filled 15
            // fields in Company Details and clicks "Appearance" loses everything
            // if the panel unmounts. Once a panel is opened it stays alive (just
            // display:none) so form state, scroll position and in-flight saves
            // all survive tab switches. First visit still lazy-mounts.
            const PANELS: { id: Section; el: React.ReactNode }[] = [
              { id: "company", el: <CompanyDetails /> },
              { id: "account", el: <AccountProfile /> },
              { id: "ai", el: <AiSettings /> },
              { id: "email", el: <EmailConnection /> },
              { id: "credits", el: <AiCreditsPanel /> },
              { id: "teams", el: <UsersRoles /> },
              { id: "apps", el: <AppsManager /> },
              { id: "webhooks", el: <WebhooksPanel /> },
              { id: "appearance", el: <AppearancePanel /> },
              { id: "devices", el: <SettingsPanel><PlanDevices /></SettingsPanel> },
              {
                id: "security",
                el: <SecurityPanel onChangePassword={() => setPwOpen(true)} />,
              },
              { id: "preferences", el: <PreferencesPanel /> },
              { id: "billing", el: <BillingPanel /> },
              { id: "notifications", el: <NotificationsPanel /> },
              { id: "backup", el: <BackupPanel /> },
              { id: "datamode", el: <DataModePanel /> },
            ];
            return PANELS.map(({ id, el }) => {
              const visited = visitedRef.current.has(id);
              if (section === id) visitedRef.current.add(id);
              if (!visited && section !== id) return null;
              return (
                <TabsContent
                  key={id}
                  value={id}
                  forceMount
                  className="mt-0"
                  style={{ display: section === id ? "block" : "none" }}
                >
                  <Suspense fallback={<p role="status" className="p-5 text-sm text-muted-foreground">Loading {ALL_NAV.find(item => item.id === id)?.label}…</p>}>{el}</Suspense>
                </TabsContent>
              );
            });
          })()}
        </div>
      </Tabs>
      {pwOpen && <Suspense fallback={null}><ChangePasswordModal open onClose={() => setPwOpen(false)} /></Suspense>}
    </div>
  );
}
