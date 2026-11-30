import "./globals.css";
import { getLang } from "@/lib/lang";

const salon = process.env.NEXT_PUBLIC_SALON_NAME || "Salong";

export const metadata = {
  title: `${salon} – Stämpelkort`,
  description: "Digital loyalty card",
};

export const viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: "#0d0d0f",
};

export default async function RootLayout({ children }) {
  const lang = await getLang();
  return (
    <html lang={lang} dir={lang === "ar" ? "rtl" : "ltr"}>
      <body className="min-h-dvh antialiased font-sans">{children}</body>
    </html>
  );
}
