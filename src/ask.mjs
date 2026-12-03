import { parseArgs } from 'node:util';
import { apiRequest } from './local.mjs';

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      status: { type: 'boolean' },
      doc: { type: 'string', multiple: true },
      context: { type: 'string' },
      json: { type: 'boolean' },
    },
  });
  if (values.status) {
    console.log(JSON.stringify(await apiRequest('/health')));
  } else {
    const prompt = positionals.join(' ').trim();
    if (!prompt) throw new Error('Usage: npm run ask -- "Question" [--doc "Google Docs URL"] [--context "Additional text"]');
    const result = await apiRequest('/v1/chat/completions', {
      messages: [{ role: 'user', content: prompt }],
      google_docs: values.doc,
      context: values.context,
    });
    console.log(values.json ? JSON.stringify(result, null, 2) : result.choices[0].message.content);
  }
} catch (error) {
  console.error(error.code ? `${error.code}: ${error.message}` : error.message);
  process.exitCode = 1;
}
