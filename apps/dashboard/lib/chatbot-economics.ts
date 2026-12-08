export const CHATBOT_PRESETS = [
  { id: "support-bot", label: "Support chatbot" },
  { id: "copilot", label: "Engineering copilot" },
] as const;

export type ChatbotPreset = typeof CHATBOT_PRESETS[number]["id"];

export type ChatbotEconomics = {
  id: ChatbotPreset;
  completed: number;
  priced: number;
  spend: number;
  costPerReply: number | null;
};
