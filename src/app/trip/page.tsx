import taco from "./family-sunset.jpeg";
import Image from "next/image";

export const metadata = { title: "Turn a family trip into a storybook | Hero Story Books", robots: { index: false } };

export default function TripPage() {
  return (
    <main className="bg-[#fff9ec] text-[#122d47]">
      <section className="mx-auto grid max-w-6xl items-center gap-8 px-6 py-10 lg:grid-cols-2 lg:py-20">
        <div>
          <a href="/" className="text-sm font-bold uppercase tracking-widest">Hero Story Books</a>
          <h1 className="my-6 font-serif text-4xl leading-tight md:text-6xl">Turn your favorite trip together into a storybook.</h1>
          <p className="text-lg leading-relaxed">Tell us about the day in a few sentences or a voice note. We use AI to help write and illustrate a story about your family. You review every page before anything prints.</p>
          <a href="#sample" className="my-5 inline-block rounded-full bg-[#123550] px-6 py-4 font-bold text-white">See inside a printed book ↓</a>
          <p><a className="font-bold underline underline-offset-4" href="/checkout?format=premium&direction=trip">Start with your trip · Hardcover $64</a></p>
          <p className="mt-3 text-sm">Softcover $39 · Digital PDF $19</p>
          <p className="mt-2 text-sm">U.S. shipping included on print books. Christmas delivery isn’t guaranteed.</p>
        </div>
        <figure>
          <Image priority className="h-auto w-full rounded-2xl shadow-lg" src={taco} alt="Lukas, Al and Michelle sharing tacos at a floating table at sunset" />
          <figcaption className="mt-4 text-center"><strong>Taco Gate · A real family trip</strong><br />Dad wanted tacos in the middle of the water for his birthday. That one wish became a storybook.</figcaption>
        </figure>
      </section>
      <section id="sample" className="bg-[#163650] px-6 py-12 text-center text-white">
        <h2 className="font-serif text-3xl">Another family story: Lukas and the Biggest Day Ever</h2>
        <p className="mx-auto my-5 max-w-lg">Watch the book, then choose Custom Story at checkout. Start with one detail your child still talks about.</p>
        <video className="mx-auto max-h-[65vh] max-w-full rounded-xl" controls playsInline preload="metadata" poster="/videos/real-books/biggest-day-ever.jpg" src="/videos/real-books/biggest-day-ever.mp4">
          <track default kind="captions" srcLang="en" label="English" src="/videos/real-books/biggest-day-ever.vtt" />
        </video>
        <a className="mt-6 inline-block rounded-full bg-[#ffdb84] px-6 py-4 font-bold text-[#122d47]" href="/checkout?format=premium&direction=trip">Create your hardcover · $64</a>
      </section>
    </main>
  );
}