import { neon } from '@neondatabase/serverless';
const sql = neon(process.env.DATABASE_URL!);
await sql`
  UPDATE webhook_endpoints
  SET disabled_at = NOW()
  WHERE id = '0175346d-9612-45ca-989d-2390d804bf29'
`;
console.log('Disabled stale ngrok webhook endpoint');
