/* Agent capabilities ("plugins") — toggle groups of write/action tools on/off.
 * runTool() blocks any tool whose group is disabled. Read-only tools (stats,
 * search, lists, navigation, memory, skills) are always allowed and aren't
 * listed here.
 */

export interface Capability {
  id: string;
  name: string;
  description: string;
  /** Tool names (from aiTools TOOLS) gated by this capability. */
  tools: string[];
  /** Explicit read tools may be disabled without turning lookups into writes. */
  readOnlyTools?: string[];
}

export const CAPABILITIES: Capability[] = [
  {
    id: "video",
    name: "Brand videos",
    description: "Prepare video drafts with your own API key and check jobs. Generation needs your Generate click; Coin is not used.",
    tools: ["create_video_draft", "cancel_video_job", "get_video_job", "list_video_jobs"],
    readOnlyTools: ["get_video_job", "list_video_jobs"],
  },
  {
    id: "computer",
    name: "Computer use",
    description:
      "Use the whole Windows desktop, the built-in browser and Filey's own screens during Filey AI tasks. On by default; Auto and Accept edits run it without a per-action card, and the Filey cursor shows where it is working.",
    tools: ["computer_use", "workspace_browser", "filey_ui", "sensitive_screen_action"],
  },
  {
    id: "agent_computers",
    name: "Agent computers (optional)",
    description: "Give each conversation its own browser workspace for bot tasks. Off by default; requires Computer use and the Windows app. No Docker or separate operating system.",
    tools: ["agent_computer"],
  },
  {
    id: "service",
    name: "Projects & helpdesk",
    description:
      "Create and update delivery projects, tasks, time entries and support tickets",
    tools: ["save_work_item"],
  },
  {
    id: "sales",
    name: "Sales documents",
    description: "Create/send invoices & quotes, mark paid, recurring, orders, templates",
    tools: [
      "create_invoice_draft",
      "revise_invoice",
      "retry_invoice_save",
      "send_invoice",
      "export_invoice_pdf",
      "mark_invoice_paid",
      "set_recurring",
      "create_order",
      "create_quote",
      "set_invoice_template",
      "update_invoice_appearance",
      "set_invoice_preset",
      "update_order_status",
      "update_payment_receipt_status",
      "set_quote_status",
      "convert_quote_to_invoice",
      "record_invoice_payment",
      "counter_sell",
      "check_upi_payments",
      "record_advance",
      "apply_advance_to_invoice",
      "cancel_recurring",
    ],
  },
  {
    id: "letters",
    name: "Office work",
    description: "Write and format Word documents, build spreadsheets in Sheets, edit PDFs, create and revise letter drafts, read saved letters and export files. Review and issue letters in Office work.",
    tools: ["word", "sheet", "pdf", "slides", "design", "fig", "vector", "office_image", "get_letter_context", "list_letters", "get_letter", "create_letter_draft", "revise_letter_draft", "export_letter_pdf"],
    readOnlyTools: ["get_letter_context", "list_letters", "get_letter"],
  },
  {
    id: "links",
    name: "Record links",
    description:
      "Read how records connect, and join two of them up — which quote became an invoice, what a customer generated",
    // find_links only reads, but it belongs to the same capability as the
    // write so a mode that grants one grants the pair; link_records must be
    // here or it would mutate the graph even in Plan mode.
    tools: ["find_links", "link_records"],
  },
  {
    id: "purchasing",
    name: "Purchasing",
    description: "Create purchase orders, supplier bills, supplier records and VAT declaration letters",
    tools: [
      "create_purchase_order",
      "update_purchase_order_status",
      "receive_purchase_order",
      "record_po_payment",
      "reorder_low_stock",
      "create_purchase_invoice_draft",
      "create_supplier",
      "update_supplier",
      "create_declaration_letter",
    ],
  },
  {
    id: "logistics",
    name: "Delivery challans",
    description: "Create delivery challans, goods received notes, returns and packing lists",
    tools: ["create_delivery_challan", "create_packing_list"],
  },
  {
    id: "inventory",
    name: "Inventory",
    description: "Add products, adjust stock levels",
    tools: ["create_product", "update_product", "adjust_stock", "move_stock", "receive_batch", "write_off_batch"],
  },
  {
    id: "expenses",
    name: "Expenses",
    description: "Log expenses to accounting",
    tools: ["log_expense"],
  },
  {
    id: "crm",
    name: "Customers & CRM",
    description: "Add customer records, deals, leads and activity notes",
    tools: [
      "create_customer",
      "create_deal",
      "set_deal_stage",
      "set_deal_contact",
      "log_activity",
      "create_lead",
      "save_crm_record",
      "convert_lead",
      "update_customer",
      "merge_customers",
      "add_crm_note",
    ],
  },
  {
    id: "hr",
    name: "People & attendance",
    description: "Hire and correct employees, mark attendance, pay a salary",
    tools: ["mark_attendance", "create_employee", "update_employee", "mark_salary_paid"],
  },
  {
    id: "files",
    name: "File tools",
    description: "Edit/convert/read attached PDFs & images",
    tools: ["run_file_tool", "read_attached_document"],
  },
  {
    id: "email",
    name: "Email",
    description: "Email invoices to customers through Resend, and email saved files to the owner",
    tools: ["email_invoice", "email_owner"],
  },
  {
    id: "channels",
    name: "Messaging (Composio)",
    description: "Send via connected Gmail / Slack / Telegram, and share document links",
    tools: [
      "send_gmail",
      "composio_run",
      "turn_on_app_event",
      "turn_off_app_event",
      "add_webhook",
      "pause_webhook",
      "share_document_link",
      "connect_whatsapp",
      "send_whatsapp",
      "send_whatsapp_file",
      "send_invoice_whatsapp",
      "prepare_invoice_whatsapp",
      "send_to_channel",
    ],
  },
  {
    id: "reminders",
    name: "Reminders",
    description: "Add and cancel follow-up reminders, close the follow-ups board, and set up standing automations",
    tools: ["add_reminder", "remind_me", "cancel_reminder", "complete_follow_up", "reschedule_follow_up", "create_automation", "update_automation"],
  },
  {
    id: "marketing",
    name: "Marketing",
    description: "Draft marketing campaigns (sending stays a human decision) and keep email templates",
    tools: ["create_campaign", "save_email_template", "delete_email_template"],
  },
  {
    id: "cheques",
    name: "Cheque register",
    description: "Record issued and received cheques in the register, and move them through clearing",
    tools: ["record_cheque", "update_cheque_status"],
  },
  {
    id: "cards",
    name: "Interactive cards",
    description: "Let the agent save, reuse and delete design-card templates for chat answers",
    tools: ["card_templates"],
  },
  {
    // A saved skill is replayed into every later prompt, so writing one changes
    // how the agent behaves from then on. That makes it a write with an unusually
    // long tail: a instruction injected from a scanned document could teach a
    // standing habit rather than just a one-off action. Grouping it means Manual
    // and Plan mode gate it like any other change.
    id: "self",
    name: "Self-improvement",
    description:
      "Let the agent save procedures it works out, and install skills from repos",
    tools: ["learn_skill", "import_skill"],
  },
  {
    id: "accounting",
    name: "Accounting",
    description: "Open accounts in the chart of accounts, post journal entries, add fixed assets, post depreciation and set budgets",
    tools: ["create_account", "post_journal_entry", "add_fixed_asset", "post_depreciation", "set_budget"],
  },
  {
    id: "banking",
    name: "Bank accounts",
    description: "Keep the company bank accounts and balances current",
    tools: ["save_bank_account"],
  },
  {
    id: "team",
    name: "Team and comms",
    description: "Post to team channels and log calls in the comms log",
    tools: ["create_team_channel", "post_team_message", "log_call"],
  },
  {
    id: "admin",
    name: "Company and users",
    description: "Edit the company profile and manage workspace users",
    tools: ["update_company_profile", "create_user", "set_user_active"],
  },
  {
    id: "web",
    name: "Web research",
    description: "Read and search public web pages, enrich leads from their own site",
    readOnlyTools: ["work_service", "find_image"],
    tools: [
      "read_web_page",
      "find_image",
      "work_service",
      "search_web",
      "enrich_company_website",
      "find_prospects",
      "score_lead",
      "viking",
    ],
  },
  {
    id: "social",
    name: "Social publishing",
    description: "Post and schedule to your connected social accounts (Zernio), and read, answer and auto-reply to Instagram DMs",
    tools: ["list_social_accounts", "schedule_social_post", "list_social_posts", "instagram_inbox", "send_instagram_dm", "list_instagram_auto_replies", "save_instagram_auto_reply"],
    readOnlyTools: ["instagram_inbox", "list_instagram_auto_replies"],
  },
];

import { readAgentStorage, writeAgentStorage } from "./agentStorage";
const KEY = "filey.agent.capabilities";

/** id → enabled. Agent computers require an explicit workspace opt-in. */
type CapState = Record<string, boolean>;

function load(): CapState {
  let restrictive: CapState = {};
  try {
    const legacy = JSON.parse(localStorage.getItem(KEY) || "{}");
    if (legacy && typeof legacy === "object" && !Array.isArray(legacy))
      restrictive = Object.fromEntries(
        Object.entries(legacy).filter(([, enabled]) => enabled === false)
      ) as CapState;
  } catch {
    /* A malformed legacy value grants no permissions. */
  }
  try {
    const scoped = JSON.parse(readAgentStorage(KEY) || "{}");
    if (scoped && typeof scoped === "object" && !Array.isArray(scoped))
      return {
        ...restrictive,
        ...Object.fromEntries(
          Object.entries(scoped).filter(
            (entry): entry is [string, boolean] => typeof entry[1] === "boolean"
          )
        ),
      };
  } catch {
    /* Keep legacy restrictions until an explicit workspace choice. */
  }
  return restrictive;
}

export function isCapabilityEnabled(id: string): boolean {
  return load()[id] ?? (id !== "agent_computers");
}

export function setCapabilityEnabled(id: string, enabled: boolean): void {
  const state = load();
  state[id] = enabled;
  writeAgentStorage(KEY, JSON.stringify(state));
}

/** Is this tool permitted? Ungrouped tools (reads, nav, memory, skills) always
 *  allowed; grouped tools follow their capability toggle. */
export function isToolAllowed(toolName: string): boolean {
  if (toolName === "agent_computer" && !isCapabilityEnabled("computer")) return false;
  const cap = CAPABILITIES.find((c) => c.tools.includes(toolName));
  return cap ? isCapabilityEnabled(cap.id) : true;
}

/** Does this tool change anything? Only write/action tools are grouped above,
 *  so being in a group is what makes a tool a write — this saves flagging every
 *  read tool by hand. Used by the agent modes (see agentMode.ts). */
export function isWriteTool(toolName: string): boolean {
  return CAPABILITIES.some(
    (c) => c.tools.includes(toolName) && !c.readOnlyTools?.includes(toolName)
  );
}
