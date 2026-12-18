import { useState, type ReactNode } from "react";
import { Check, Copy } from "lucide-react";
import { Button } from "@kompast/ui/Button";
import { Card } from "@kompast/ui/Card";
import { Tabs } from "@kompast/ui/Tabs";
import { useTranslation } from "@kompast/i18n";

const TOKEN_PLACEHOLDER = "kmp_YOUR_TOKEN";

/** Copy button with its own "copied" state; copying silently no-ops when the clipboard API is unavailable. */
function CopyButton({ text }: { text: string }) {
  const { t } = useTranslation("tokens");
  const [copied, setCopied] = useState(false);
  return (
    <Button
      variant="outline"
      size="sm"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        } catch {
        }
      }}
    >
      {copied ? <Check size={14} /> : <Copy size={14} />}
      {copied ? t("copied") : t("copy")}
    </Button>
  );
}

function CodeBlock({ code }: { code: string }) {
  return (
    <div className="flex items-start gap-2">
      <pre className="min-w-0 flex-1 overflow-x-auto rounded-[6px] border border-border bg-surface-2 px-3 py-2 font-mono text-[12.5px] leading-relaxed text-text">
        <code>{code}</code>
      </pre>
      <CopyButton text={code} />
    </div>
  );
}

function Step({ n, children }: { n: number; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      <p className="text-[13.5px] text-text-2">
        <span className="mr-1.5 font-semibold text-text">{n}.</span>
        {children}
      </p>
    </div>
  );
}

function Note({ children }: { children: ReactNode }) {
  return <p className="text-[12.5px] text-text-3">{children}</p>;
}

function SubHeading({ children }: { children: ReactNode }) {
  return <h3 className="text-[13.5px] font-semibold text-text">{children}</h3>;
}

type TabKey = "claude-code" | "claude-desktop" | "codex" | "grok" | "other";

export function McpGuide({ mcpUrl, token }: { mcpUrl: string; token: string | null }) {
  const { t } = useTranslation("tokens");
  const [tab, setTab] = useState<TabKey>("claude-code");
  const TOKEN = token ?? TOKEN_PLACEHOLDER;
  const URL = mcpUrl;

  const claudeCodeCmd = `claude mcp add --transport http kompast ${URL} --header "Authorization: Bearer ${TOKEN}"`;
  const claudeCodeJson = `{
  "mcpServers": {
    "kompast": {
      "type": "http",
      "url": "${URL}",
      "headers": { "Authorization": "Bearer \${KOMPAST_TOKEN}" }
    }
  }
}`;
  const desktopHeader = `Bearer ${TOKEN}`;
  const desktopConfig = `{
  "mcpServers": {
    "kompast": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "${URL}", "--header", "Authorization:\${AUTH_HEADER}"],
      "env": { "AUTH_HEADER": "Bearer ${TOKEN}" }
    }
  }
}`;
  const codexCmd = `export KOMPAST_TOKEN=${TOKEN}
codex mcp add kompast --url ${URL} --bearer-token-env-var KOMPAST_TOKEN`;
  const codexToml = `[mcp_servers.kompast]
url = "${URL}"
bearer_token_env_var = "KOMPAST_TOKEN"`;
  const grokCmd = `grok mcp add --transport http kompast ${URL} --header "Authorization: Bearer ${TOKEN}"`;
  const grokToml = `[mcp_servers.kompast]
url = "${URL}"
headers = { "Authorization" = "Bearer \${KOMPAST_TOKEN}" }`;
  const grokApi = `from openai import OpenAI

client = OpenAI(api_key=XAI_API_KEY, base_url="https://api.x.ai/v1")
response = client.responses.create(
    model="<grok model>",
    input="List my Kompast docs",
    tools=[{
        "type": "mcp",
        "server_url": "${URL}",
        "server_label": "kompast",
        "headers": {"Authorization": "Bearer ${TOKEN}"},
    }],
)`;

  const prompts = [t("prompt1"), t("prompt2"), t("prompt3"), t("prompt4"), t("prompt5"), t("prompt6")];

  return (
    <div className="mb-8">
      <Card>
        <div className="border-b border-border px-5 py-3">
          <h2 className="type-headline">{t("mcpHeading")}</h2>
          <p className="mt-1 text-[13.5px] text-text-2">{t("mcpIntro")}</p>
        </div>
        <div className="flex flex-col gap-4 p-5">
          <div className="flex flex-col gap-1.5">
            <SubHeading>{t("mcpUrlLabel")}</SubHeading>
            <CodeBlock code={URL} />
            <Note>{token ? t("mcpTokenFilled") : t("mcpTokenPlaceholder")}</Note>
          </div>

          <Tabs
            variant="pill"
            className="self-start max-w-full overflow-x-auto"
            active={tab}
            onChange={(k) => setTab(k as TabKey)}
            items={[
              { key: "claude-code", label: t("mcpTabClaudeCode") },
              { key: "claude-desktop", label: t("mcpTabClaudeDesktop") },
              { key: "codex", label: t("mcpTabCodex") },
              { key: "grok", label: t("mcpTabGrok") },
              { key: "other", label: t("mcpTabOther") },
            ]}
          />

          <div className="flex flex-col gap-4" role="tabpanel">
            {tab === "claude-code" && (
              <>
                <Step n={1}>{t("ccStep1")}</Step>
                <CodeBlock code={claudeCodeCmd} />
                <Step n={2}>{t("ccStep2")}</Step>
                <CodeBlock code={claudeCodeJson} />
              </>
            )}

            {tab === "claude-desktop" && (
              <>
                <SubHeading>{t("cdOptionA")}</SubHeading>
                <Step n={1}>{t("cdAStep1")}</Step>
                <Step n={2}>{t("cdAStep2")}</Step>
                <CodeBlock code={desktopHeader} />
                <ul className="list-disc space-y-1 pl-5">
                  <li className="text-[12.5px] text-text-3">{t("cdACaveat1")}</li>
                  <li className="text-[12.5px] text-text-3">{t("cdACaveat2")}</li>
                  <li className="text-[12.5px] text-text-3">{t("cdACaveat3")}</li>
                </ul>
                <SubHeading>{t("cdOptionB")}</SubHeading>
                <Step n={1}>{t("cdBStep1")}</Step>
                <CodeBlock code={desktopConfig} />
                <Step n={2}>{t("cdBStep2")}</Step>
                <Note>{t("cdBNote")}</Note>
              </>
            )}

            {tab === "codex" && (
              <>
                <Step n={1}>{t("codexStep1")}</Step>
                <CodeBlock code={codexCmd} />
                <Step n={2}>{t("codexStep2")}</Step>
                <CodeBlock code={codexToml} />
              </>
            )}

            {tab === "grok" && (
              <>
                <SubHeading>{t("grokCli")}</SubHeading>
                <Step n={1}>{t("grokCliStep1")}</Step>
                <CodeBlock code={grokCmd} />
                <Step n={2}>{t("grokCliStep2")}</Step>
                <CodeBlock code={grokToml} />
                <SubHeading>{t("grokApi")}</SubHeading>
                <Note>{t("grokApiNote")}</Note>
                <CodeBlock code={grokApi} />
              </>
            )}

            {tab === "other" && (
              <>
                <p className="text-[13.5px] text-text-2">{t("otherIntro")}</p>
                <ul className="list-disc space-y-1 pl-5 text-[13.5px] text-text-2">
                  <li>{t("otherTransport")}</li>
                  <li>{t("otherUrl")}</li>
                  <li>{t("otherHeader")}</li>
                  <li>{t("otherNoOauth")}</li>
                </ul>
              </>
            )}
          </div>
        </div>
      </Card>

      <Card className="mt-4">
        <div className="border-b border-border px-5 py-3">
          <h2 className="type-headline">{t("promptsHeading")}</h2>
          <p className="mt-1 text-[13.5px] text-text-2">{t("promptsIntro")}</p>
        </div>
        <div className="flex flex-col gap-2 p-5">
          {prompts.map((p) => (
            <div key={p} className="flex items-start gap-2">
              <p className="min-w-0 flex-1 rounded-[6px] border border-border bg-surface-2 px-3 py-2 text-[13px] text-text">{p}</p>
              <CopyButton text={p} />
            </div>
          ))}
        </div>
      </Card>
    </div>
  );
}
