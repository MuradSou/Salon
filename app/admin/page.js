import { isAdmin } from "@/lib/auth";
import { db } from "@/lib/supabase";
import AdminLogin from "@/components/AdminLogin";
import AdminDashboard from "@/components/AdminDashboard";

export const dynamic = "force-dynamic";
export const metadata = { title: "Admin", robots: { index: false, follow: false } };

async function countWhere(build) {
  const { count } = await build(db().from("customers").select("id", { count: "exact", head: true }));
  return count ?? 0;
}

export default async function AdminPage() {
  if (!(await isAdmin())) return <AdminLogin />;

  const since = new Date();
  since.setDate(since.getDate() - 7);

  const [total, subscribed, rewardsReady, newThisWeek] = await Promise.all([
    countWhere((q) => q),
    countWhere((q) => q.eq("sms_consent", true).is("unsubscribed_at", null)),
    countWhere((q) => q.gte("points", 5)),
    countWhere((q) => q.gte("created_at", since.toISOString())),
  ]);

  return <AdminDashboard stats={{ total, subscribed, rewardsReady, newThisWeek }} />;
}
