import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { apiRequest } from './local.mjs';

const baseDir = process.env.INIT_CWD || process.cwd();

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      status: { type: 'boolean' },
      file: { type: 'string', multiple: true },
      context: { type: 'string' },
      json: { type: 'boolean' },
    },
  });
  if (values.status) {
    console.log(JSON.stringify(await apiRequest('/health')));
  } else {
    const prompt = positionals.join(' ').trim();
    if (!prompt) throw new Error('Usage: npm run ask -- "Question" [--file "C:\\path\\to\\file.md"] [--context "Additional text"]');
    const files = values.file?.map((filePath) => (filePath ? resolve(baseDir, filePath) : filePath));
    const result = await apiRequest('/v1/chat/completions', {
      messages: [{ role: 'user', content: prompt }],
      ...(files?.length ? { files } : {}),
      ...(values.context ? { context: values.context } : {}),
    });
    console.log(values.json ? JSON.stringify(result, null, 2) : result.choices[0].message.content);
  }
} catch (error) {
  if (error.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' && /--doc\b/.test(error.message)) {
    console.error('--doc was removed in 0.7.0. Use --file <path> instead.');
  } else {
    console.error(error.code ? `${error.code}: ${error.message}` : error.message);
  }
  process.exitCode = 1;
}
