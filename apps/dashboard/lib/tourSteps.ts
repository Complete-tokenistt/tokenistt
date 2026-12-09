import type { TourStep } from "@/components/Tour";

export function buildTourSteps(): TourStep[] {
  return [
    {
      target: '[data-tour="tour-getstarted"]',
      title: "Connect an AI application",
      body: "Create an application key, send a test request, and open its activity record.",
    },
    {
      target: '[data-tour="tour-group-Analytics"]',
      title: "See where spending comes from",
      body: "Review recorded costs by application or cost center and export the underlying records.",
    },
    {
      target: '[data-tour="tour-group-Activity"]',
      title: "Follow a request",
      body: "Inspect gateway calls, synced agent sessions, flagged runs, and alerts.",
    },
    {
      target: '[data-tour="tour-group-Budgets & Controls"]',
      title: "Set the rules",
      body: "Set spending limits and review the requests that need approval.",
    },
  ];
}
