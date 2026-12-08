import type { ComponentType, SVGProps } from "react";
import {
  IconGrid, IconList, IconBell, IconShield, IconGavel, IconPlug, IconShuffle,
  IconTag, IconKey, IconDatabase, IconReceipt, IconRuler, IconPuzzle, IconTrendingUp,
  IconTarget, IconColumns, IconChart, IconFlask, IconPresentation, IconUsers, IconGear,
} from "@/components/icons";

type Icon = ComponentType<SVGProps<SVGSVGElement>>;
export type NavItem = { href: string; label: string; icon: Icon };
export type NavGroup = { label: string; items: NavItem[] };

const groups: [string, NavItem[]][] = [
  ["Overview", [{ href: "/", label: "Overview", icon: IconGrid }]],
  ["Analytics", [
    { href: "/usage", label: "Spending ledger", icon: IconChart },
    { href: "/cost-attribution", label: "By application", icon: IconTag },
    { href: "/cost-centers", label: "Cost centers", icon: IconDatabase },
    { href: "/chargebacks", label: "Allocations", icon: IconReceipt },
    { href: "/unit-economics", label: "Cost per outcome", icon: IconRuler },
    { href: "/customer-economics", label: "Customer economics", icon: IconUsers },
    { href: "/reconciliation", label: "Invoices", icon: IconPuzzle },
    { href: "/forecasting", label: "Forecast", icon: IconTrendingUp },
    { href: "/roi", label: "ROI", icon: IconTarget },
    { href: "/board-reports", label: "Reports", icon: IconPresentation },
  ]],
  ["Activity", [
    { href: "/requests", label: "Requests", icon: IconList },
    { href: "/agent-activity", label: "Agent sessions", icon: IconList },
    { href: "/runs", label: "Flagged runs", icon: IconShield },
    { href: "/alerts", label: "Alerts", icon: IconBell },
    { href: "/audit", label: "Audit log", icon: IconReceipt },
  ]],
  ["Optimization", [
    { href: "/routing", label: "Routing rules", icon: IconShuffle },
    { href: "/benchmark", label: "Benchmarks", icon: IconChart },
    { href: "/simulator", label: "Historical replay", icon: IconFlask },
  ]],
  ["Budgets & Controls", [
    { href: "/budgets", label: "Budgets", icon: IconShield },
    { href: "/governance", label: "Rules", icon: IconGavel },
    { href: "/approvals", label: "Approvals", icon: IconGavel },
    { href: "/shadow-ai", label: "Unapproved usage", icon: IconBell },
  ]],
  ["AI Models", [{ href: "/model-comparison", label: "AI Models", icon: IconColumns }]],
  ["Integrations", [
    { href: "/providers", label: "Providers", icon: IconPlug },
    { href: "/settings", label: "Provider credentials", icon: IconGear },
    { href: "/keys", label: "Application keys", icon: IconKey },
    { href: "/connectors", label: "Connectors", icon: IconPlug },
  ]],
  ["Settings", [{ href: "/team", label: "Team", icon: IconUsers }]],
];

const experimental = new Set(["/roi", "/board-reports", "/benchmark", "/simulator"]);
export const NAV_GROUPS: NavGroup[] = groups.map(([label, items]) => ({
  label,
  items: items.filter(item => process.env.NEXT_PUBLIC_EXPERIMENTAL === "1" || !experimental.has(item.href)),
}));

export const SECTION_META: Record<string, { title: string; kicker: string; desc: string }> = {
  "/": { title: "Overview", kicker: "Monitor", desc: "Is everything okay? Spend, budget health, and alerts at a glance." },
  "/usage": { title: "Usage", kicker: "Monitor", desc: "Every request — filterable, sortable, exportable. The drill-down when Overview raises a question." },
  "/requests": { title: "Request history", kicker: "Monitor", desc: "Every request through the gateway, with cost, tokens, latency and outcome." },
  "/alerts": { title: "Alerts", kicker: "Monitor", desc: "Budget warnings and breaches, and where they were sent." },
  "/shadow-ai": { title: "Shadow AI", kicker: "Monitor", desc: "Review recent requests flagged by the gateway." },
  "/budgets": { title: "Budgets", kicker: "Control", desc: "Set limits, see status, get warned before they're blown." },
  "/governance": { title: "Governance & Policies", kicker: "Control", desc: "Control what's allowed to run, and prove it after the fact." },
  "/agent-activity": { title: "Agent activity", kicker: "Monitor", desc: "Coding-agent sessions, memories and the code graph your CLI synced with `tokenistt sync`." },
  "/keys": { title: "API keys", kicker: "Control", desc: "Keys your apps and editors use to call the gateway. Create, cap, and revoke them." },
  "/providers": { title: "Providers & Keys", kicker: "Control", desc: "See where provider spending was recorded and manage provider credentials." },
  "/runs": { title: "Agent runs", kicker: "Control", desc: "Runs that looped or ran away, and what was done about them." },
  "/approvals": { title: "Approvals", kicker: "Control", desc: "Requests held by policy until someone signs off." },
  "/connectors": { title: "Connectors", kicker: "Control", desc: "Link GitHub, Jira, Slack, Linear, Analytics, Salesforce and CI/CD to attribute spend to real work." },
  "/audit": { title: "Audit log", kicker: "Control", desc: "Immutable record of admin actions and automated decisions." },
  "/routing": { title: "Routing", kicker: "Control", desc: "Configure how requests get directed across models and providers." },
  "/cost-attribution": { title: "Cost Attribution", kicker: "Value", desc: "Connect spend to the product features and initiatives actually driving it." },
  "/cost-centers": { title: "Cost Centers", kicker: "Value", desc: "Spend broken down by cost center, month over month." },
  "/chargebacks": { title: "Chargebacks", kicker: "Value", desc: "Turn spend into an internal billing / allocation artifact." },
  "/unit-economics": { title: "Unit Economics", kicker: "Value", desc: "What does this actually cost per outcome?" },
  "/customer-economics": { title: "Customer Economics", kicker: "Value", desc: "Track chatbot spend per lead and per customer." },
  "/reconciliation": { title: "Invoice Reconciliation", kicker: "Value", desc: "Match provider invoices against calculated gateway spend." },
  "/forecasting": { title: "Forecasting", kicker: "Plan", desc: "Project what's coming, not just report what happened." },
  "/roi": { title: "ROI Dashboard", kicker: "Plan", desc: "Is a given AI initiative actually worth what it costs?" },
  "/model-comparison": { title: "Model Comparison", kicker: "Plan", desc: "Should we be using a different model or provider for this task?" },
  "/benchmark": { title: "Benchmarking", kicker: "Plan", desc: "Score models and providers against your own eval set." },
  "/simulator": { title: "Simulator", kicker: "Plan", desc: "What would happen if we changed something?" },
  "/board-reports": { title: "Board Reports", kicker: "Plan", desc: "Package the workspace into something presentable outside the engineering org." },
  "/team": { title: "Team", kicker: "Workspace", desc: "Members, roles, and per-member spend." },
  "/settings": { title: "Settings", kicker: "Workspace", desc: "Save the provider credentials used by connected applications." },
  "/onboarding": { title: "Get started", kicker: "Setup", desc: "From zero to your first real request." },
  "/demo": { title: "Breaker demo", kicker: "Activity", desc: "Watch the gateway isolate a runaway agent." },
};
