import { isAdmin } from "@/lib/auth";
import { db } from "@/lib/supabase";
import { stockholmNow } from "@/lib/booking";
import AdminLogin from "@/components/AdminLogin";
import AdminDashboard from "@/components/AdminDashboard";

export const dynamic = "force-dynamic";
export const metadata = { title: "Admin", robots: { index: false, follow: false } };

async function count(table, build) {
  const { count } = await build(db().from(table).select("id", { count: "exact", head: true }));
  return count ?? 0;
}

export default async function AdminPage() {
  if (!(await isAdmin())) return <AdminLogin />;

  const today = stockholmNow().date;
  const since = new Date();
  since.setDate(since.getDate() - 7);

  const [total, subscribed, rewardsReady, newThisWeek, bookingsToday] = await Promise.all([
    count("customers", (q) => q),
    count("customers", (q) => q.eq("sms_consent", true).is("unsubscribed_at", null)),
    count("customers", (q) => q.gte("points", 5)),
    count("customers", (q) => q.gte("created_at", since.toISOString())),
    count("appointments", (q) => q.eq("appointment_date", today).neq("status", "cancelled")),
  ]);

  return (
    <AdminDashboard
      today={today}
      stats={{ total, subscribed, rewardsReady, newThisWeek, bookingsToday }}
      salon={process.env.NEXT_PUBLIC_SALON_NAME || "Salong"}
    />
  );
}
