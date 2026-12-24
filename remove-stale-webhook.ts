import { neon } from '@neondatabase/serverless';
const sql = neon(process.env.DATABASE_URL!);
await sql`
  DELETE FROM webhook_endpoints
  WHERE id = '0175346d-9612-45ca-989d-2390d804bf29'
`;
console.log('Removed stale ngrok webhook endpoint');
