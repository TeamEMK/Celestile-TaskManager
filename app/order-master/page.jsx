import { getServerSession } from 'next-auth';
import { authOptions } from '@/app/api/auth/[...nextauth]/route';
import { redirect } from 'next/navigation';
import { isAdminRoles } from '@/lib/pages';
import OrderMasterClient from './OrderMasterClient';

export const dynamic = 'force-dynamic';

// Page access itself is the per-user access matrix (middleware, '/order-master').
export default async function OrderMasterPage() {
  const session = await getServerSession(authOptions);
  if (!session?.user) redirect('/login');
  return <OrderMasterClient isAdmin={isAdminRoles(session.user.roles || [])} />;
}
