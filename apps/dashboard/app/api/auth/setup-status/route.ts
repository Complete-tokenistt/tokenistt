import { NextResponse } from 'next/server';
import { getPool, isDbAvailable } from '@/lib/db';
import { isOpenMode } from '@/lib/auth';

/** Public: tells the login page whether to offer first-run owner setup. */
export async function GET() {
  if (isOpenMode()) return NextResponse.json({ needsSetup: false });
  if (!(await isDbAvailable())) {
    return NextResponse.json({ error: { message: 'Database unavailable' } }, { status: 503 });
  }
  const { rows } = await getPool().query(
    'SELECT 1 FROM users WHERE password_hash IS NOT NULL LIMIT 1'
  );
  return NextResponse.json({ needsSetup: rows.length === 0 });
}
