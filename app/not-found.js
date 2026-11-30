export default function NotFound() {
  return (
    <main className="flex min-h-dvh items-center justify-center p-6 text-center">
      <div>
        <p className="text-5xl">✂</p>
        <p className="mt-4 text-white/70">Sidan hittades inte / Page not found</p>
        <a href="/" className="mt-6 inline-block text-gold-400 underline">
          ← Start
        </a>
      </div>
    </main>
  );
}
