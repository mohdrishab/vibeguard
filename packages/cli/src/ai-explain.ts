import type { Issue } from '@closed-door/core';

const MAX_EXPLAINED = 5;

function buildPrompt(issue: Issue): string {
  // Only the title, description and already-redacted snippet leave the machine.
  const snippet = issue.evidence[0]?.snippet ?? '';
  return [
    'You are a code reviewer. In at most 3 sentences, explain the root cause of this finding and how to fix it.',
    `Finding: ${issue.title}`,
    `Details: ${issue.description}`,
    snippet === '' ? '' : `Code: ${snippet}`,
  ].join('\n');
}

async function askOllama(prompt: string): Promise<string> {
  const response = await fetch('http://localhost:11434/api/generate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: process.env.VIBEGUARD_OLLAMA_MODEL ?? 'llama3.2',
      prompt,
      stream: false,
    }),
  });
  if (!response.ok) {
    throw new Error(`Ollama returned HTTP ${response.status}`);
  }
  return ((await response.json()) as { response?: string }).response?.trim() ?? '';
}

async function askGemini(prompt: string, key: string): Promise<string> {
  const response = await fetch(
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
    },
  );
  if (!response.ok) {
    throw new Error(`Gemini returned HTTP ${response.status}`);
  }
  const data = (await response.json()) as {
    candidates?: { content?: { parts?: { text?: string }[] } }[];
  };
  return data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ?? '';
}

/**
 * Explains the top findings with Gemini (when GEMINI_API_KEY is set) or a
 * local Ollama server otherwise. Returns finding id → explanation; failures
 * are reported through `onError` and never abort the scan.
 */
export async function explainFindings(
  issues: readonly Issue[],
  onError: (message: string) => void,
): Promise<Map<string, string>> {
  const key = process.env.GEMINI_API_KEY?.trim();
  const result = new Map<string, string>();
  for (const issue of issues.slice(0, MAX_EXPLAINED)) {
    try {
      const prompt = buildPrompt(issue);
      const text =
        key === undefined || key === '' ? await askOllama(prompt) : await askGemini(prompt, key);
      if (text !== '') {
        result.set(issue.id, text);
      }
    } catch (error: unknown) {
      onError(`AI explanation failed: ${error instanceof Error ? error.message : String(error)}`);
      break;
    }
  }
  return result;
}
