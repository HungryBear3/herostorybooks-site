import { RealBookVideos } from '@/components/real-book-videos';
import Link from 'next/link';
import { NamePreview } from '@/components/name-preview';
import { HomeStoryTracking } from '@/components/home-story-tracking';
import { getFathersDayCountdown, type FathersDayCountdown } from '@/lib/fathers-day';
import {
  PRINT_TIMING_AFTER_APPROVAL,
  PROOF_REVIEW_ASSURANCE,
  PROOF_VOLUME_NOTE,
} from '@/lib/proof-turnaround';
import {
  HOME_PRINT_HOLD,
  HOME_PROOF_ESTIMATE,
  HOME_PROOF_ESTIMATE_SENTENCE,
} from '@/lib/home-order-facts';
import { AfterOrderBlock } from '@/components/after-order-block';
import { PUBLIC_CATALOG, type PublicProductId } from '@/lib/public-catalog';
import { PUBLIC_HOME_FAQS } from '@/lib/public-faqs';

type TierId = 'digital' | 'softcover' | 'hardcover';

type Tier = {
  id: TierId;
  name: string;
  price: number;
  sub: string;
  blurb: string;
  badge?: string;
  featured?: boolean;
};

/** Display tier id -> public contract format id. */
const CATALOG_PRODUCT_ID: Record<TierId, PublicProductId> = {
  digital: 'digital',
  softcover: 'classic',
  hardcover: 'premium',
};

function catalogPrice(id: TierId): number {
  const product = PUBLIC_CATALOG.products.find((p) => p.id === CATALOG_PRODUCT_ID[id]);
  if (!product) throw new Error(`No public catalog product for tier ${id}`);
  return product.priceMinorUnits / 100;
}

// Canonical pricing now comes from src/lib/public-catalog.ts, which is also
// what the public JSON API, the JSON-LD, and /llms.txt serve. The tier ids
// here are the display ids this layout has always used; `catalogPrice` maps
// them onto the contract's format ids, so a price can no longer be changed on
// one surface and not the others. tests/public-catalog.test.ts asserts the
// contract still equals src/lib/orders.ts FORMAT_META.priceCents, i.e. what
// Stripe actually charges.
const tiers: Tier[] = [
  {
    id: 'digital',
    name: 'Digital PDF',
    price: catalogPrice('digital'),
    sub: 'Proof first, then high-resolution PDF',
    blurb: `We email a digital proof first, ${HOME_PROOF_ESTIMATE}. The full high-resolution PDF comes with it, so you can print it at home, share it, or read it on any screen right away. No printing or shipping step.`,
    featured: true,
  },
  {
    id: 'softcover',
    name: 'Classic softcover',
    price: catalogPrice('softcover'),
    sub: '8.5″ × 8.5″ · perfect-bound',
    blurb: 'Full-color matte pages, a perfect-bound spine, and a keepsake feel without the hardcover price. You review the complete personalized interior before anything prints.',
  },
  {
    id: 'hardcover',
    name: 'Premium hardcover',
    price: catalogPrice('hardcover'),
    sub: '8.5″ × 8.5″ · keepsake gift finish',
    blurb: 'Premium full-color pages, sturdy case binding, and a gift-ready finish for grandparents and big occasions. You review the complete personalized interior before anything prints.',
  },
];

const sampleBooks = [
  {
    // Was hsb-lukas-print-front-cover.jpg, which carried "Made for Lukas
    // Kaplun" on the cover subtitle — exposing a real customer surname on
    // a marketing tile. Swapped to the watercolor dinosaur cover, which
    // shows the child + dinosaurs without any real-name overlay. This is
    // the ONE cover-style tile in the 3-card cluster (cards 2 and 3 are
    // now interior spreads, per the "at most one cover-style per cluster"
    // rule).
    tag: 'WATERCOLOR DINOSAUR COVER',
    title: 'A Dinosaur Adventure Cover',
    star: 'the child',
    tone: 'hardcover',
    image: '/assets/lukas-watercolor-dino-cover.jpg',
    copy: 'A watercolor dinosaur cover proof — example of the personalized cover direction, with no real customer details on the artwork.',
  },
  {
    // Was lukas-dino-companion-proof.jpg, which shows only a T-Rex and a
    // Triceratops in a forest — no child. Card copy claimed "Lukas meets
    // the dinosaur," which the image did not back up. Swapped to the
    // bedtime proof, where the child is clearly present alongside the
    // dinosaur dream-bubble.
    tag: 'DINOSAUR STORY ART',
    title: 'Bedtime With Dinosaurs',
    star: 'the child',
    tone: 'softcover',
    image: '/assets/lukas-dino-bedtime-proof.jpg',
    copy: 'A bedtime spread from the proof set — the child reading the book while a friendly dinosaur dream takes shape above the lamp. Illustration only, no story text overlaid.',
  },
  {
    // Was lukas-watercolor-adventure-page.jpg. The jungle-kneeling shot
    // had the child far from camera with a small, indistinct face —
    // likeness was visibly weak in QA. Swapped to the "King of All
    // Dinosaurs" interior proof from the print book set: the child's
    // face is centered, in focus, smiling, and reads unambiguously as
    // the canonical Lukas. The page-text panel sits cleanly in the
    // lower-left corner of the image, so it reads as an intentional
    // inside-book proof rather than an unreadable hero thumbnail.
    // Tag + title + copy updated honestly to reflect it is an interior
    // proof, not a watercolor-direction concept.
    tag: 'INTERIOR PROOF',
    title: 'Lukas, King of All Dinosaurs',
    star: 'the child',
    tone: 'digital',
    image: '/assets/hsb-lukas-print-story-21.jpg',
    copy: 'A real interior proof with a stronger Lukas likeness — the same proof-approved book that digital orders receive as a high-resolution PDF.',
  },
];

const lukasStorySnippets = [
  {
    page: '1',
    title: 'The wish',
    body: 'Lukas did not want to just visit Dinosaur World. He wanted to be a real dinosaur, with a tail behind him and jungle light on his claws.',
    image: '/assets/hsb-lukas-print-story-01.jpg',
    imageAlt: 'Real Lukas dinosaur book story page for The wish',
  },
  {
    page: '2',
    title: 'The big decision',
    body: 'The leaves smelled wet and green. Lukas could stay where the room was quiet, or he could step through the bright doorway. He stepped through.',
    image: '/assets/hsb-lukas-print-story-07.jpg',
    imageAlt: 'Real Lukas dinosaur book story page for The big decision',
  },
  {
    page: '3',
    title: 'The two sides of Lukas',
    body: 'One side of him was T-Rex brave. One side was triceratops strong. Lukas stood between them and understood that both sides belonged to him.',
    image: '/assets/hsb-lukas-print-story-16.jpg',
    imageAlt: 'Real Lukas dinosaur book story page for The two sides of Lukas',
  },
  {
    page: 'Final',
    title: 'The crown',
    body: 'The brontosauruses lowered a leafy crown onto his head. Lukas held very still. Then the whole valley stomped once, very softly, for their king.',
    image: '/assets/hsb-lukas-print-story-21.jpg',
    imageAlt: 'Real Lukas dinosaur book story page for The crown',
  },
];

const kindDragonSample = {
  id: 'kind-dragon',
  source: 'Lukas / Kind Dragon v5',
  status: 'Sample',
  framing: 'Proof preview',
  title: 'Lukas and the Kind Dragon',
  summary:
    'A kindness-first adventure with family moments, Brody, and a shy dragon — shown so parents can see the story depth, page style, and proof-review quality before ordering.',
  cover: '/assets/kind-dragon-v5/cover.jpg',
  contactSheet: '/assets/kind-dragon-v5/contact-sheet.jpg',
  pages: [
    {
      page: '1',
      title: 'A Scale in the Creek',
      body: 'Lukas and Brody find a shimmering scale beside the creek. It glows like kindness waiting to become an adventure.',
      image: '/assets/kind-dragon-v5/01-scale-in-the-creek.jpg',
      imageAlt: 'Digital sample page from Lukas and the Kind Dragon showing Lukas and Brody by a creek',
    },
    {
      page: '4',
      title: 'Mom Finds the First Clue',
      body: 'Mom spots silver footprints by the mossy stones, and Lukas follows carefully so Brody can splash along too.',
      image: '/assets/kind-dragon-v5/04-first-clue.jpg',
      imageAlt: 'Digital sample page from Lukas and the Kind Dragon showing Lukas, Mom, and Brody near creek stones',
    },
    {
      page: '13',
      title: 'The Big Dragon Problem',
      body: 'A young dragon who cannot shine learns that gentle help can be braver than rushing toward a fix.',
      image: '/assets/kind-dragon-v5/13-big-dragon-problem.jpg',
      imageAlt: 'Digital sample page from Lukas and the Kind Dragon showing Lukas meeting a blue dragon',
    },
    {
      page: '19',
      title: 'The Dragon Lantern',
      body: 'Lukas carries the lantern home through Dragonwood, with the forest glowing around his family and friends.',
      image: '/assets/kind-dragon-v5/19-dragon-lantern.jpg',
      imageAlt: 'Digital sample page from Lukas and the Kind Dragon showing Lukas holding a dragon lantern at dusk',
    },
    {
      page: '23',
      title: 'The Bravest Magic',
      body: 'At bedtime, the little dragons remember what Lukas showed them: kindness can be the strongest kind of magic.',
      image: '/assets/kind-dragon-v5/23-bravest-magic.jpg',
      imageAlt: 'Digital sample page from Lukas and the Kind Dragon showing bedtime with Brody and little dragons',
    },
  ],
};

const frenchFryCitySample = {
  id: 'french-fry-city',
  source: 'Lukas / French Fry City hardcover',
  status: 'Sample',
  framing: 'Finished book preview',
  title: 'Lukas and the French Fry City',
  summary:
    'A newer finished-book sample built from a child’s own dream logic: family, friends, Brody, hockey, gingerbread streets, and safe bedtime magic.',
  cover: '/assets/french-fry-city/cover.jpg',
  contactSheet: '/assets/french-fry-city/contact-sheet.jpg',
  pages: [
    {
      page: '3',
      title: 'The City Appears',
      body: 'Lukas steps into a bright, silly city where his own idea becomes the beginning of a whole adventure.',
      image: '/assets/french-fry-city/03-french-fry-city.jpg',
      imageAlt: 'Printed proof page from Lukas and the French Fry City showing Lukas in a bright French Fry City scene',
    },
    {
      page: '6',
      title: 'Hockey with Friends',
      body: 'Friends, games, and real kid details turn the story into something that feels made for one child, not pulled from a template.',
      image: '/assets/french-fry-city/06-hockey-friends.jpg',
      imageAlt: 'Printed proof page from Lukas and the French Fry City showing Lukas playing hockey with a friend',
    },
    {
      page: '13',
      title: 'The Gingerbread Door',
      body: 'A glowing doorway opens into the next chapter, keeping the scene magical while the child stays clearly recognizable.',
      image: '/assets/french-fry-city/13-gingerbread-door.jpg',
      imageAlt: 'Printed proof page from Lukas and the French Fry City showing Lukas entering a gingerbread doorway',
    },
    {
      page: '15',
      title: 'A Sweet New Friend',
      body: 'The book can hold funny, specific moments while still reading like a warm bedtime keepsake.',
      image: '/assets/french-fry-city/15-gingerbread-friend.jpg',
      imageAlt: 'Printed proof page from Lukas and the French Fry City showing Lukas meeting a gingerbread friend',
    },
    {
      page: '24',
      title: 'Reading the Map',
      body: 'Family scenes bring the adventure home, with the proof showing how story, likeness, and page design work together.',
      image: '/assets/french-fry-city/24-family-story-map.jpg',
      imageAlt: 'Printed proof page from Lukas and the French Fry City showing a family reading a glowing story map',
    },
    {
      page: '28',
      title: 'Safe Dreams',
      body: 'The ending settles into bedtime: the world is big and magical, but the child is safe, loved, and home.',
      image: '/assets/french-fry-city/28-safe-dreams.jpg',
      imageAlt: 'Printed proof page from Lukas and the French Fry City showing Lukas asleep with dream scenes around the room',
    },
  ],
};

const digitalStorySamples = [kindDragonSample, frenchFryCitySample] as const;

const showcaseBooks = [
  {
    id: 'biggest-day-ever',
    eyebrow: 'Printed book sample',
    title: 'Lukas and the Biggest Day Ever',
    summary:
      'A personalized adventure with family and Brody, from Gingerbread City to a brave day on Lake Michigan.',
    leadPage: '19',
    pages: [
      { page: '1', title: 'Gingerbread City', note: 'The adventure begins', image: '/assets/showcase/biggest-day-ever/page-01.jpg' },
      { page: '6', title: 'The Caramel Volcano', note: 'A surprising turn', image: '/assets/showcase/biggest-day-ever/page-06.jpg' },
      { page: '13', title: 'A Clever Save', note: 'Lukas saves the day', image: '/assets/showcase/biggest-day-ever/page-13.jpg' },
      { page: '17', title: 'Bowling in Chicago', note: 'A family outing', image: '/assets/showcase/biggest-day-ever/page-17.jpg' },
      { page: '19', title: 'The Megalodon', note: 'A lake adventure', image: '/assets/showcase/biggest-day-ever/page-19.jpg' },
      { page: '24', title: 'Home Together', note: 'A warm ending', image: '/assets/showcase/biggest-day-ever/page-24.jpg' },
    ],
  },
  {
    id: 'dog-city',
    eyebrow: 'Recent watercolor proof',
    title: 'Lukas Was a Dog in Dog City',
    summary:
      'A playful city adventure where fire trucks, storms, dinosaurs, and one friendly idea bring two worlds together.',
    leadPage: '17',
    pages: [
      { page: '5', title: 'The Dog Fire Truck', note: 'Action scene', image: '/assets/showcase/dog-city/page-05.jpg' },
      { page: '8', title: 'The Sky Changes', note: 'Atmospheric scene', image: '/assets/showcase/dog-city/page-08.jpg' },
      { page: '17', title: 'The First Friendly Idea', note: 'Child-led story moment', image: '/assets/showcase/dog-city/page-17.jpg' },
      { page: '23', title: 'The Connected City', note: 'Finale scene', image: '/assets/showcase/dog-city/page-23.jpg' },
    ],
  },
  {
    id: 'pasta-planet',
    eyebrow: 'Recent watercolor proof',
    title: 'Lukas and the Pasta Planet',
    summary:
      'A bright space-food adventure with cinematic landscapes, surprising scale, and a warm trip home.',
    leadPage: '19',
    pages: [
      { page: '6', title: 'Lift-Off', note: 'Opening spectacle', image: '/assets/showcase/pasta-planet/page-06.jpg', focalPoint: '22% 50%' },
      { page: '10', title: 'Planet Discovery', note: 'Imaginative world', image: '/assets/showcase/pasta-planet/page-10.jpg', focalPoint: '20% 50%' },
      { page: '19', title: 'Cinematic Adventure', note: 'Hero composition', image: '/assets/showcase/pasta-planet/page-19.jpg', focalPoint: '20% 50%' },
      { page: '24', title: 'Home Again', note: 'Warm closing scene', image: '/assets/showcase/pasta-planet/page-24.jpg', focalPoint: '22% 50%' },
    ],
  },
] as const;

const physicalBookPhotos = [
  {
    title: 'Lukas, King of the Dinosaurs',
    edition: 'Softcover',
    photos: [
      { title: 'Story spread', image: '/assets/hsb-lukas-dino-photo-hands-1.jpg', imageAlt: 'A real softcover dinosaur book opened to a Lukas story spread' },
      { title: 'Dinosaur feast', image: '/assets/hsb-lukas-dino-photo-feast.jpg', imageAlt: 'A real softcover dinosaur book opened to an illustrated feast spread' },
    ],
  },
  {
    title: 'Lukas and the Biggest Day Ever',
    edition: 'Softcover',
    photos: [
      { title: 'Printed cover', image: '/assets/physical-books/biggest-day-softcover-cover.jpg', imageAlt: 'The printed softcover of Lukas and the Biggest Day Ever on a table' },
      { title: 'Bowling spread', image: '/assets/physical-books/biggest-day-softcover-bowling.jpg', imageAlt: 'The real softcover opened to a family bowling story spread' },
    ],
  },
  {
    title: 'Lukas and the Pasta Planet',
    edition: 'Hardcover',
    photos: [
      { title: 'Bridge spread', image: '/assets/physical-books/pasta-planet-hardcover-bridge.jpg', imageAlt: 'A real casewrap hardcover opened to the pasta bridge story spread' },
      { title: 'Space spread', image: '/assets/physical-books/pasta-planet-hardcover-space.jpg', imageAlt: 'A real casewrap hardcover opened to the illustrated pasta space spread' },
    ],
  },
] as const;


const comparisonRows = [
  ['Personalized illustrated story', true, true, true],
  ['Full-color illustrated spreads', true, true, true],
  ['Digital proof before print', true, true, true],
  ['US shipping included', false, true, true],
  ['Keepsake hardcover finish', false, false, true],
  ['PDF copy', true, true, true],
];

function cx(...classes: Array<string | false | undefined>) {
  return classes.filter(Boolean).join(' ');
}

export function EditorialPageShell({ active, children }: { active?: 'home' | 'sample' | 'pricing'; children: React.ReactNode }) {
  // Neutral outer wrapper keeps the page visuals (min-height, background, text
  // color) while the global banner and contentinfo landmarks sit as siblings of
  // the page main region — not nested inside it — so header/footer keep roles.
  return (
    <div className="min-h-screen bg-[#f8f0dd] text-[#1f1a16]">
      <EditorialHeader active={active} />
      <main>{children}</main>
      <EditorialFooter />
    </div>
  );
}

/**
 * Honest Father's Day urgency badge. Hidden once the event has passed.
 * Copy stays non-promising ("best chance" / "order by") because shipping
 * carriers vary.
 */
function FathersDayBadge({
  countdown,
  variant = 'default',
}: {
  countdown: FathersDayCountdown;
  variant?: 'default' | 'inverted';
}) {
  if (countdown.tier === 'past-event' || !countdown.badgeCopy) return null;
  const palette =
    variant === 'inverted'
      ? 'border-[#e2c889]/40 bg-[#e2c889]/15 text-[#fff8ec]'
      : countdown.tier === 'last-call' || countdown.tier === 'final-hours'
        ? 'border-[#a64c4c]/40 bg-[#a64c4c]/12 text-[#1f1a16]'
        : countdown.tier === 'digital-only'
          ? 'border-[#695f54]/40 bg-[#fff8ec] text-[#1f1a16]'
          : 'border-[#a64c4c]/35 bg-[#fff8ec] text-[#1f1a16]';
  return (
    <p
      className={`inline-flex items-center gap-2 rounded-full border px-4 py-1.5 text-[12px] font-semibold ${palette}`}
      aria-label="Father's Day timing"
    >
      <span aria-hidden="true">⏳</span>
      {countdown.badgeCopy}
    </p>
  );
}

function EditorialHeader({ active }: { active?: 'home' | 'sample' | 'pricing' }) {
  const mobileLinks = [
    ['How it works', '/#how'],
    ['Sample', '/samples'],
    ['Pricing', '/#pricing'],
    ['FAQ', '/#faq'],
    ['Start your book', '/checkout'],
  ] as const;

  const linkClass = (id: typeof active) => cx(
    'text-sm font-medium underline-offset-8 transition hover:text-[#a64c4c]',
    active === id ? 'text-[#1f1a16] underline decoration-[#a64c4c]' : 'text-[#695f54]'
  );

  return (
    <header className="sticky top-0 z-50 border-b border-[#dfd2b8] bg-[#f8f0dd]/95 backdrop-blur">
      <div className="mx-auto flex max-w-6xl items-center justify-between gap-3 px-4 py-4 min-[375px]:gap-4 min-[375px]:px-5 md:px-8">
        <Link href="/" className="flex min-w-0 items-center gap-2 font-serif text-sm font-semibold uppercase tracking-[0.1em] text-[#1f1a16] min-[375px]:gap-3 min-[375px]:text-base min-[375px]:tracking-[0.14em] md:text-lg">
          <span className="h-2 w-2 shrink-0 rounded-full bg-[#a64c4c] shadow-[0_0_0_4px_rgba(166,76,76,0.14)]" />
          <span className="hidden min-[375px]:inline">HeroStoryBooks</span>
          <span className="inline min-[375px]:hidden">HSB</span>
        </Link>
        <nav className="hidden items-center gap-8 md:flex">
          <Link href="/#how" className={linkClass('home')}>How it works</Link>
          <Link href="/samples" className={linkClass('sample')}>Sample</Link>
          <Link href="/#pricing" className={linkClass('pricing')}>Pricing</Link>
          <Link href="/#faq" className="text-sm font-medium text-[#695f54] transition hover:text-[#a64c4c]">FAQ</Link>
          <PrimaryCta href="/checkout" size="sm">Start your book</PrimaryCta>
        </nav>
        <div className="flex shrink-0 items-center gap-2 md:hidden">
          <a href="/checkout" className="rounded-full bg-[#1f1a16] px-4 py-2 text-xs font-semibold uppercase tracking-[0.16em] text-[#fff8ec] shadow-sm">
            Start
          </a>
          <details className="group relative">
            <summary
              className="flex h-10 w-10 cursor-pointer list-none items-center justify-center rounded-full border border-[#dfd2b8] bg-[#fff8ec] text-[#1f1a16] shadow-sm marker:hidden"
              aria-label="Open navigation menu"
            >
              <span className="sr-only">Menu</span>
              <span className="flex flex-col gap-1" aria-hidden="true">
                <span className="block h-0.5 w-4 rounded-full bg-current" />
                <span className="block h-0.5 w-4 rounded-full bg-current" />
                <span className="block h-0.5 w-4 rounded-full bg-current" />
              </span>
            </summary>
            <div className="absolute right-0 top-12 w-56 overflow-hidden rounded-2xl border border-[#dfd2b8] bg-[#fff8ec] p-2 shadow-[0_18px_45px_-24px_rgba(31,26,22,0.5)]">
              {mobileLinks.map(([label, href]) => (
                href.startsWith('/checkout') ? (
                  <a
                    key={label}
                    href={href}
                    className="block rounded-xl px-4 py-3 text-sm font-semibold text-[#1f1a16] transition hover:bg-[#f1dfbd]"
                  >
                    {label}
                  </a>
                ) : (
                  <Link
                    key={label}
                    href={href}
                    className="block rounded-xl px-4 py-3 text-sm font-semibold text-[#1f1a16] transition hover:bg-[#f1dfbd]"
                  >
                    {label}
                  </Link>
                )
              ))}
            </div>
          </details>
        </div>
      </div>
    </header>
  );
}

function EditorialFooter() {
  return (
    <footer className="border-t border-[#dfd2b8] bg-[#f5ead2]">
      <div className="mx-auto grid max-w-6xl gap-8 px-5 py-10 md:grid-cols-[1.4fr_1fr_1fr] md:px-8">
        <div>
          <div className="mb-3 flex items-center gap-3 font-serif text-lg font-semibold uppercase tracking-[0.14em]">
            <span className="h-2 w-2 rounded-full bg-[#a64c4c]" />
            HeroStoryBooks
          </div>
          <p className="max-w-sm text-sm leading-6 text-[#695f54]">
            Personalized children&apos;s books, made from your child&apos;s photo or a written description, plus their interests and family story. Approved by you before we print.
          </p>
        </div>
        <FooterLinks title="Product" items={[["How it works", "/#how"], ["See a sample", "/samples"], ["Pricing", "/#pricing"], ["Gift ideas", "/gifts"], ["About", "/about"], ["Start your book", "/checkout"]]} />
        <FooterLinks title="Help" items={[['FAQ', '/#faq'], ['support@herostorybooks.com', 'mailto:support@herostorybooks.com'], ['Privacy', '/privacy'], ['Terms', '/terms']]} />
      </div>
      <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 border-t border-[#dfd2b8] px-5 py-5 text-xs text-[#695f54] md:px-8">
        <span>© 2026 HeroStoryBooks · Made by a small team in Chicago · <a href="mailto:support@herostorybooks.com" className="hover:text-[#a64c4c]">support@herostorybooks.com</a></span>
        <span>SSL-encrypted · Stripe-secured · US shipping included on printed books</span>
      </div>
    </footer>
  );
}

function FooterLinks({ title, items }: { title: string; items: Array<[string, string]> }) {
  return (
    <div>
      <h3 className="mb-3 font-serif text-lg font-semibold text-[#1f1a16]">{title}</h3>
      <ul className="space-y-2 text-sm text-[#695f54]">
        {items.map(([label, href]) => (
          <li key={label}>{href.startsWith('/checkout') ? <a href={href} className="hover:text-[#a64c4c]">{label}</a> : <Link href={href} className="hover:text-[#a64c4c]">{label}</Link>}</li>
        ))}
      </ul>
    </div>
  );
}

function PrimaryCta({ href, children, size = 'md' }: { href: string; children: React.ReactNode; size?: 'sm' | 'md' | 'lg' }) {
  return (
    <a
      href={href}
      className={cx(
        'inline-flex items-center justify-center rounded-full bg-[#1f1a16] font-semibold uppercase tracking-[0.14em] text-[#fff8ec] shadow-[0_10px_25px_-18px_rgba(31,26,22,0.6)] transition hover:-translate-y-0.5 hover:bg-[#332a22]',
        size === 'sm' && 'px-5 py-2.5 text-xs',
        size === 'md' && 'px-6 py-3 text-xs',
        size === 'lg' && 'px-8 py-4 text-sm'
      )}
    >
      {children}
    </a>
  );
}

function GhostCta({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <Link href={href} className="inline-flex items-center justify-center rounded-full border border-[#c9b891] px-6 py-3 text-xs font-semibold uppercase tracking-[0.14em] text-[#1f1a16] transition hover:border-[#a64c4c] hover:text-[#a64c4c]">
      {children}
    </Link>
  );
}

export function VerifiedRatings({ ratings }: { ratings: readonly number[] }) {
  if (ratings.length === 0) return null;
  return (
    <section className="mx-auto max-w-6xl px-5 py-16 md:px-8">
      <SectionHeader eyebrow="Reader ratings" title="Ratings from verified orders." sub="Shared anonymously with permission and reviewed before posting. Every currently eligible approved rating appears here, whatever the score. Not every customer leaves or shares a rating." centered />
      <ul className="flex flex-wrap justify-center gap-4">
        {ratings.map((rating, index) => (
          <li key={index} className="rounded-2xl border border-[#d8c6a2] bg-[#fff8ec] px-6 py-5 text-center">
            <p className="font-serif text-2xl font-semibold text-[#1f1a16]">{rating} out of 5</p>
            <p className="mt-1 text-sm text-[#695f54]">Anonymous · Verified order</p>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function EditorialHomePage({ trip = false, ratings = null }: { trip?: boolean; ratings?: React.ReactNode } = {}) {
  return (
    <EditorialPageShell active="home">
      <HeroSection trip={trip} />
      <TrustStrip />
      <NamePreview />
      <HowItWorksSection />
      <SamplePreviewSection />
      <RealBookVideos compact />
      {ratings}
      <PrivacyBand />
      <PricingPreviewSection />
      <SeasonalCallout />
      <AfterOrderBlock />
      <FaqSection />
      <FinalCta />
    </EditorialPageShell>
  );
}

function HeroSection({ trip }: { trip: boolean }) {
  const fathersDay = getFathersDayCountdown();
  return (
    <section className="relative overflow-hidden">
      <div className="absolute inset-0 opacity-60 [background:radial-gradient(circle_at_20%_10%,#fff4d6_0,transparent_32%),radial-gradient(circle_at_80%_0,#ead8b8_0,transparent_28%)]" />
      <div className={`relative mx-auto grid max-w-6xl items-center gap-12 px-5 ${trip ? 'py-16' : 'pb-16 pt-8'} md:grid-cols-[1.02fr_0.98fr] md:px-8 md:py-24`}>
        <div>
          {trip ? (
            <div className="-mt-10 md:mt-0">
              <h1 className="font-serif text-[2.55rem] leading-[1.04] tracking-tight md:text-6xl">Turn your favorite family trip into <em className="text-[#964239]">a storybook.</em></h1>
              <p className="mt-3 leading-6">Share a few memories. We’ll use AI to help write and illustrate your child’s adventure. You approve every page before we print.</p>
              <Link href="/samples" className="mt-4 flex items-center gap-4 rounded-xl border border-[#d8c6a2] bg-[#fff8ec] p-2">
                <img src="/assets/showcase/pasta-planet/wonder.jpg" width="88" height="88" className="shrink-0 rounded-lg" alt="Lukas holding a fork and gazing up at a glowing pasta planet" />
                <span className="font-semibold text-[#8f3f3f] underline underline-offset-4">See a sample book →</span>
              </Link>
              <p className="my-3 text-center text-sm"><strong>Digital from $19</strong> · Print from $39</p>
              <div className="flex justify-center"><PrimaryCta href="/checkout" size="lg">Start your book</PrimaryCta></div>
            </div>
          ) : <>
          <div className="mb-5 inline-flex rounded-full border border-[#d8c6a2] bg-[#fff8ec]/65 px-4 py-2 text-[11px] font-bold uppercase tracking-[0.22em] text-[#695f54]">
            Personalized children&apos;s books
          </div>
          <h1 className="max-w-3xl font-serif text-[clamp(3.2rem,8vw,7.9rem)] font-medium leading-[0.86] tracking-[-0.045em] text-[#1f1a16]">
            Your child becomes <em className="font-normal italic text-[#a64c4c]">the hero</em> of the story.
          </h1>
          <p className="mt-4 leading-6 text-[#695f54]">Tell us about a family trip, a bedtime ritual, or a joke only your child gets. We use AI to turn it into an illustrated book you approve before printing.</p>
          <HomeStoryTracking>
          <nav data-home-story-picker aria-label="Choose a story" className="mt-4 max-w-xl">
            <Link href="/checkout?direction=custom" prefetch={false} className="block rounded-xl bg-[#873834] px-4 py-4 text-center font-semibold text-white hover:bg-[#692a27]">Start your Custom Story →</Link>
            <p style={{textAlign:'center',fontSize:'clamp(13px,4vw,14px)',letterSpacing:'-0.015em',margin:'8px 0 12px'}}>Digital $19 · Softcover $39 · Hardcover $64</p>
            <Link href="/checkout?format=premium" prefetch={false} data-home-gift-format className="mb-3 flex min-h-[44px] flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-xl border-2 border-[#873834] px-4 py-3 text-[#873834] hover:bg-[#fff8ec] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#873834]"><span>Giving it as a gift?</span><span className="font-semibold">Choose Hardcover · $64 →</span></Link>
            <div data-home-gift-value className="mb-3 rounded-xl border border-[#d8c6a2] bg-[#fff8ec] px-4 py-3 text-sm leading-6 text-[#51483f]">
              <p><span className="font-semibold text-[#1f1a16]">What the $64 hardcover includes:</span> the Custom Story option, the PDF of your book, a full digital proof before anything prints, one consolidated revision round, and US shipping.</p>
              <p data-home-no-photo className="mt-2"><span className="font-semibold text-[#1f1a16]">No photo needed.</span> Before payment, add either a photo or a written description of the hero. If you prefer not to upload a photo, describe them in words instead.</p>
              <a href="#real-books" className="mt-2 inline-block font-semibold text-[#8f3f3f] underline underline-offset-4">Watch a real printed book being opened →</a>
            </div>
            <details><summary className="cursor-pointer py-3 font-semibold">Need inspiration? Browse four story ideas</summary>
            <div className="grid grid-cols-2 gap-2">
              {[
                ['Dragon quest', '/checkout?direction=dragon'],
                ['Space voyage', '/checkout?direction=space'],
                ['Dinosaur discovery', '/checkout?direction=dinosaur'],
                ['Ocean dreams', '/checkout?direction=ocean'],
              ].map(([label,href]) => <Link key={href} href={href} prefetch={false} className="rounded-xl bg-[#873834] px-2 py-3 text-center text-sm font-semibold text-white hover:bg-[#692a27]">{label}</Link>)}
            </div>
            </details>
          </nav>
          <details data-home-sample-details className="mt-3 max-w-xl rounded-xl border border-[#d8c6a2] bg-[#fff8ec] p-2">
            <summary data-home-sample className="flex cursor-pointer items-center gap-4 font-semibold text-[#873834] underline">
              <img src="/assets/showcase/kings/page-15.jpg" alt="" width="52" height="52" className="shrink-0 rounded-lg" />See inside Lukas and the Kings
            </summary>
            <img data-home-sample-page className="mx-auto mt-3 h-auto w-full max-w-sm rounded-lg" src="/assets/showcase/kings/page-15.jpg" alt="Lukas and Brody face to face with a T. rex" loading="lazy" />
            <Link href="/samples#lukas-and-the-kings" prefetch={false} className="block p-3 text-center font-semibold text-[#873834] underline">See all four illustrations →</Link>
          </details>
          </HomeStoryTracking>
          <p className="mt-4 max-w-xl text-sm leading-7 text-[#695f54]">
            Looking for a birthday or family keepsake? Explore <Link href="/gifts" className="font-semibold text-[#8f3f3f] underline decoration-[#d8c6a2] underline-offset-4">personalized storybook gift ideas</Link>.
          </p>
          </>}
          <aside aria-labelledby="holiday-gift-notice" className="mt-6 max-w-xl rounded-2xl border border-[#d8c6a2] bg-[#fff8ec] p-5 text-sm leading-6 text-[#51483f]">
            <h2 id="holiday-gift-notice" className="font-semibold text-[#1f1a16]">Planning a holiday gift?</h2>
            <p className="mt-2">{trip ? 'Printed books ordered now are unlikely to arrive before Christmas. A Digital PDF is the faster option.' : 'Printed-book arrival before Christmas is not guaranteed.'} Printing begins only after you approve your proof, and production and shipping times vary.</p>
            <p className="mt-2">Digital PDF orders have no printing or shipping step; story creation and proof preparation still take time.</p>
            <Link href="#after-order" className="mt-3 inline-block font-semibold text-[#8f3f3f] underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-4">See delivery details</Link>
          </aside>
          {!trip && <>
          <div className="mt-8 flex flex-col gap-3 sm:flex-row">
            <PrimaryCta href="/checkout" size="lg">Start your book</PrimaryCta>
            <GhostCta href="/samples">See a sample</GhostCta>
          </div>
          {fathersDay.tier !== 'past-event' && (
            <div className="mt-4">
              <FathersDayBadge countdown={fathersDay} />
            </div>
          )}
          <p className="mt-5 text-sm italic text-[#695f54]">
            <b className="not-italic text-[#1f1a16]">Digital $19</b> · <b className="not-italic text-[#1f1a16]">Softcover $39</b> · <b className="not-italic text-[#1f1a16]">Hardcover $64</b>
            <span className="block text-sm not-italic font-semibold text-[#a64c4c]">US shipping included on printed books</span>
          </p>
          </>}
        </div>
        <BookCoverStack />
      </div>
    </section>
  );
}

function BookCoverStack() {
  return (
    // Single strong main visual — no floating side thumbs. Both the
    // upper-right interior-page inset and the lower-left bedside thumb
    // were removed in the 2026-05-19 hotfix series; the prior
    // composition kept reading as a "loose-sticker" collage at every
    // viewport. The watercolor cover + its caption panel is the hero.
    <div className="relative mx-auto w-full max-w-[520px]">
      <div className="overflow-hidden rounded-[1.75rem] border border-[#d8c6a2] bg-[#fff8ec] shadow-[0_30px_80px_-50px_rgba(31,26,22,0.55)]">
        <div className="aspect-[4/5] bg-[#eadfc7]">
          {/* Current locked watercolor direction: use the polished Kind
              Dragon sample cover as the above-fold anchor instead of
              the older, cartoonier dinosaur mockup. The child sits low
              in the frame, so this crop keeps both the face and title
              readable on desktop and mobile. */}
          <img
            src="/assets/kind-dragon-v5/cover.jpg"
            alt="Watercolor sample cover — Lukas and the Kind Dragon"
            className="h-full w-full object-cover object-[50%_42%]"
          />
        </div>
        <div className="border-t border-[#eadfc7] p-5">
          <div className="mb-1 text-[10px] font-bold uppercase tracking-[0.22em] text-[#a64c4c]">Current watercolor proof</div>
          <p className="font-serif text-2xl leading-tight text-[#1f1a16]">A polished sample cover in the current watercolor direction — personalized, warm, and ready for proof review.</p>
        </div>
      </div>
      {/* Above-fold side thumbnails. The previous pass swapped tiny
          text-bearing page screenshots out; this pass fixes two new
          issues spotted in QA:
            (1) lukas-dino-companion-proof.jpg shows only two
                dinosaurs and no child, so it cannot serve as "Lukas
                with a friendly dinosaur." Replaced with the bedtime
                proof, which shows the child clearly.
            (2) lukas-watercolor-dino-cover.jpg now lives as the main
                hero center, so reusing it as a side thumb made the
                hero look like two near-identical covers. Side thumb
                moved to the jungle adventure illustration for a
                visually distinct second impression. */}
      {/* Both side thumbs removed in 2026-05-19 hotfix series. The
          upper-right interior-page inset was removed first (likeness
          break + readable body copy at thumbnail size). The lower-left
          bedside thumb was removed second after launch review: even
          when repositioned below the caption panel it still read as a
          loose sticker rather than an intentional design element. The
          hero is now a single watercolor cover + caption — no collage. */}
    </div>
  );
}

function BookFace({ title, star, tag }: { title: string; star: string; tag: string }) {
  return (
    <div className="flex h-full flex-col justify-between rounded-lg border border-white/35 bg-[#fff8ec]/90 p-5 text-center text-[#1f1a16] shadow-inner">
      <div className="text-[10px] font-bold uppercase tracking-[0.22em] text-[#a64c4c]">{tag}</div>
      <div>
        <div className="mx-auto mb-5 grid h-20 w-20 place-items-center rounded-full border border-[#dbc58f] bg-[#f5ead2] font-serif text-4xl">✦</div>
        <h3 className="font-serif text-2xl leading-none">{title}</h3>
      </div>
      <div className="text-xs uppercase tracking-[0.18em] text-[#695f54]">starring {star}</div>
    </div>
  );
}

function TrustStrip() {
  const items = [
    'Full digital proof before any printing',
    'One consolidated revision round before approval',
    'You review every page before approving',
    'US shipping included on printed books',
    'Photo and data handling explained in our Privacy Policy',
    'Stripe-secured checkout',
  ];
  return (
    <div className="border-y border-[#dfd2b8] bg-[#fff8ec]/55">
      <div className="mx-auto flex max-w-6xl flex-wrap gap-x-8 gap-y-3 px-5 py-5 text-sm text-[#695f54] md:px-8">
        {items.map((item) => <span key={item} className="inline-flex items-center gap-2"><span className="text-[#a64c4c]">✓</span>{item}</span>)}
      </div>
    </div>
  );
}

function SectionHeader({ eyebrow, title, sub, centered = false }: { eyebrow: string; title: string; sub?: string; centered?: boolean }) {
  return (
    <div className={cx('mb-10', centered && 'mx-auto max-w-3xl text-center')}>
      <div className="mb-3 text-[11px] font-bold uppercase tracking-[0.24em] text-[#a64c4c]">{eyebrow}</div>
      <h2 className="font-serif text-4xl font-medium leading-tight tracking-[-0.02em] text-[#1f1a16] md:text-6xl">{title}</h2>
      {sub && <p className="mt-4 text-base leading-7 text-[#695f54] md:text-lg">{sub}</p>}
    </div>
  );
}

function HowItWorksSection() {
  const steps = [
    ['1', 'Tell us about your child', 'Their name, a photo or a written description, and a few details — age, interests, anything special. Voice note optional.'],
    ['2', 'We craft their illustrated story', 'Your child becomes the hero through a format-specific illustrated story, writing personalized to their details, and keepsake front and back matter.'],
    ['3', 'You approve before anything prints', `We email a full digital proof. ${HOME_PRINT_HOLD} One consolidated revision round is included before approval, and we correct genuine identity, anatomy, text, and continuity errors we introduced.`],
  ];
  return (
    <section id="how" className="mx-auto max-w-6xl px-5 pt-10 pb-4 md:px-8 md:pt-16 md:pb-6">
      <SectionHeader eyebrow="How it works" title="A custom book without the custom-project chaos." centered />
      <div className="grid gap-5 md:grid-cols-3">
        {steps.map(([n, title, body]) => (
          <article key={n} className="relative rounded-2xl border border-[#d8c6a2] bg-[#fff8ec] p-7 shadow-[0_20px_60px_-50px_rgba(31,26,22,0.35)]">
            <div className="mb-8 inline-grid h-10 w-10 place-items-center rounded-full bg-[#a64c4c] font-serif text-xl text-white">{n}</div>
            <h3 className="mb-3 font-serif text-2xl font-semibold text-[#1f1a16]">{title}</h3>
            <p className="text-sm leading-6 text-[#695f54]">{body}</p>
          </article>
        ))}
      </div>
    </section>
  );
}

function SamplePreviewSection() {
  return (
    <section className="bg-[#fff8ec]/45 pt-4 pb-20 md:pt-6 md:pb-20">
      <div className="mx-auto max-w-6xl px-5 md:px-8">
        <SectionHeader eyebrow="Website samples" title="Three personalized worlds, made for one child." sub="These finished-book and watercolor samples show the level of story, art, and proof review parents can expect. Each new paid book still gets its own proof and approval pass." />
        <div className="space-y-10">
          {showcaseBooks.map((book, index) => (
            <ShowcaseBookFeature key={book.id} book={book} reverse={index % 2 === 1} />
          ))}
        </div>
        <div className="mt-9"><GhostCta href="/samples">Read the sample pages</GhostCta></div>
      </div>
    </section>
  );
}

function ShowcaseBookFeature({
  book,
  reverse = false,
}: {
  book: (typeof showcaseBooks)[number];
  reverse?: boolean;
}) {
  const lead = book.pages.find((page) => page.page === book.leadPage) ?? book.pages[0];
  const supporting = book.pages.filter((page) => page.page !== book.leadPage).slice(0, 2);
  const focalPoint = (page: (typeof showcaseBooks)[number]['pages'][number]) =>
    'focalPoint' in page ? page.focalPoint : '50% 50%';
  const gallery = (
    <div className="grid grid-cols-[1.18fr_0.82fr] grid-rows-2 gap-3">
      <figure className="relative row-span-2 overflow-hidden rounded-3xl border border-[#d8c6a2] bg-[#f5ead2] shadow-[0_24px_70px_-52px_rgba(31,26,22,0.4)]">
        <img src={lead.image} alt={`${book.title}, page ${lead.page}: ${lead.title}`} className="h-full min-h-[420px] w-full object-cover" style={{ objectPosition: focalPoint(lead) }} loading="lazy" />
        <figcaption className="absolute bottom-3 left-3 rounded-full bg-[#1f1a16]/90 px-3 py-2 text-[10px] font-bold uppercase tracking-[0.16em] text-[#fff8ec]">Page {lead.page}</figcaption>
      </figure>
      {supporting.map((page) => (
        <figure key={page.page} className="relative overflow-hidden rounded-2xl border border-[#d8c6a2] bg-[#f5ead2]">
          <img src={page.image} alt={`${book.title}, page ${page.page}: ${page.title}`} className="h-full min-h-[200px] w-full object-cover" style={{ objectPosition: focalPoint(page) }} loading="lazy" />
          <figcaption className="absolute bottom-2 left-2 rounded-full bg-[#1f1a16]/90 px-3 py-1.5 text-[9px] font-bold uppercase tracking-[0.14em] text-[#fff8ec]">Page {page.page}</figcaption>
        </figure>
      ))}
    </div>
  );

  const copy = (
    <div className="self-center">
      <div className="text-[11px] font-bold uppercase tracking-[0.24em] text-[#a64c4c]">{book.eyebrow}</div>
      <h3 className="mt-3 font-serif text-4xl font-medium leading-tight text-[#1f1a16] md:text-5xl">{book.title}</h3>
      <p className="mt-4 text-base leading-7 text-[#695f54]">{book.summary}</p>
      <div className="mt-6 flex flex-wrap gap-2">
        {book.pages.map((page) => (
          <span key={page.page} className="rounded-full border border-[#d8c6a2] bg-[#fff8ec] px-3 py-2 text-xs font-semibold text-[#695f54]">Page {page.page} · {page.note}</span>
        ))}
      </div>
      <div className="mt-7"><GhostCta href={`/samples#${book.id}`}>See sample pages</GhostCta></div>
    </div>
  );

  return (
    <article className="grid gap-8 rounded-[2rem] border border-[#d8c6a2] bg-[#fff8ec] p-5 shadow-[0_26px_70px_-55px_rgba(31,26,22,0.45)] md:p-8 lg:grid-cols-[1.08fr_0.92fr] lg:gap-12">
      {reverse ? <>{copy}{gallery}</> : <>{gallery}{copy}</>}
    </article>
  );
}

const galleryBooks = [{
  id: 'lukas-and-the-kings',
  eyebrow: 'Watercolor adventure',
  title: 'Lukas and the Kings',
  summary: 'A walk with Brody turns into a dinosaur adventure all the way to Heart City.',
  leadPage: '15',
  pages: [
    { page: '5', title: 'Off for a Walk', note: 'Lukas and Brody', image: '/assets/showcase/kings/page-05.jpg' },
    { page: '11', title: 'Backyard Giants', note: 'A Stegosaurus sighting', image: '/assets/showcase/kings/page-11.jpg' },
    { page: '15', title: 'Face to Face', note: 'Meeting T. rex', image: '/assets/showcase/kings/page-15.jpg' },
    { page: '25', title: 'Heart City', note: 'Jumping for joy with Brody', image: '/assets/showcase/kings/page-25.jpg' },
  ],
} as const, ...showcaseBooks];

function ShowcaseGallery() {
  const focalPoint = (page: (typeof galleryBooks)[number]['pages'][number]) =>
    'focalPoint' in page ? page.focalPoint : '50% 50%';

  return (
    <div className="space-y-10">
      {galleryBooks.map((book) => (
        <section id={book.id} key={book.id} className="scroll-mt-24 rounded-[2rem] border border-[#d8c6a2] bg-[#fff8ec] p-5 shadow-[0_26px_70px_-55px_rgba(31,26,22,0.45)] md:p-8">
          <div className="mb-6 flex flex-col gap-3 md:flex-row md:items-end md:justify-between">
            <div>
              <div className="text-[11px] font-bold uppercase tracking-[0.24em] text-[#a64c4c]">{book.eyebrow}</div>
              <h2 className="mt-2 font-serif text-3xl font-medium leading-tight text-[#1f1a16] md:text-4xl">{book.title}</h2>
              <p className="mt-2 max-w-3xl text-sm leading-6 text-[#695f54]">{book.summary}</p>
            </div>
            <span className="w-fit rounded-full border border-[#d8c6a2] bg-[#f5ead2] px-3 py-2 text-[10px] font-bold uppercase tracking-[0.16em] text-[#695f54]">Digital sample · illustrative only</span>
          </div>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {book.pages.map((page) => (
              <article key={page.page} className="overflow-hidden rounded-2xl border border-[#d8c6a2] bg-[#f8f0dd]">
                <img src={page.image} alt={`${book.title}, page ${page.page}: ${page.title}`} className="aspect-square w-full object-cover" style={{ objectPosition: focalPoint(page) }} loading="lazy" />
                <div className="p-4">
                  <div className="text-[10px] font-bold uppercase tracking-[0.18em] text-[#a64c4c]">Page {page.page}</div>
                  <h3 className="mt-1 font-serif text-xl font-semibold leading-tight text-[#1f1a16]">{page.title}</h3>
                  <p className="mt-2 text-sm leading-6 text-[#695f54]">{page.note}</p>
                </div>
              </article>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

function DigitalStoryFeature({
  sample,
  compact = false,
}: {
  sample: (typeof digitalStorySamples)[number];
  compact?: boolean;
}) {
  return (
    <section className={cx('rounded-[2rem] border border-[#d8c6a2] bg-[#fff8ec] shadow-[0_26px_70px_-55px_rgba(31,26,22,0.45)]', compact ? 'p-4 md:p-6' : 'p-5 md:p-8')}>
      <div className="grid gap-7 lg:grid-cols-[0.92fr_1.08fr]">
        <div>
          <div className="mb-4 flex flex-wrap gap-2">
            <span className="rounded-full border border-[#d8c6a2] bg-[#f5ead2] px-3 py-1 text-[10px] font-bold uppercase tracking-[0.18em] text-[#695f54]">{sample.status}</span>
            <span className="rounded-full bg-[#1f1a16] px-3 py-1 text-[10px] font-bold uppercase tracking-[0.18em] text-[#fff8ec]">{sample.framing}</span>
          </div>
          <figure className="overflow-hidden rounded-2xl border border-[#d8c6a2] bg-[#f5ead2]">
            <img
              src={sample.cover}
              alt={`Digital sample cover for ${sample.title}`}
              className="aspect-square w-full object-cover"
              loading={compact ? 'lazy' : undefined}
            />
          </figure>
          <p className="mt-4 text-sm leading-6 text-[#695f54]">
            This is a finished sample shown to preview the level of story, art, and page design parents can expect. Each paid book still gets its own proof and approval pass.
          </p>
          <a href="/samples" className="mt-4 inline-flex text-sm font-semibold text-[#a64c4c] underline-offset-4 hover:underline">
            See all pages
          </a>
        </div>
        <div>
          <div className="mb-5">
            <div className="text-[11px] font-bold uppercase tracking-[0.24em] text-[#a64c4c]">{sample.source}</div>
            <h3 className="mt-2 font-serif text-4xl font-medium leading-tight text-[#1f1a16]">{sample.title}</h3>
            <p className="mt-3 text-base leading-7 text-[#695f54]">
              {sample.summary}
            </p>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            {sample.pages.slice(0, compact ? 4 : sample.pages.length).map((page) => (
              <article key={page.page} className="overflow-hidden rounded-2xl border border-[#d8c6a2] bg-[#f8f0dd]">
                <img
                  src={page.image}
                  alt={page.imageAlt}
                  className="aspect-square w-full object-cover"
                  loading="lazy"
                />
                <div className="p-4">
                  <div className="text-[10px] font-bold uppercase tracking-[0.18em] text-[#a64c4c]">Page {page.page}</div>
                  <h4 className="mt-1 font-serif text-xl font-semibold leading-tight text-[#1f1a16]">{page.title}</h4>
                  <p className="mt-2 text-sm leading-6 text-[#695f54]">{page.body}</p>
                </div>
              </article>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}

function KindDragonFeature({ compact = false }: { compact?: boolean }) {
  return <DigitalStoryFeature sample={kindDragonSample} compact={compact} />;
}

function PhysicalBookPhotoSection() {
  return (
    <section className="rounded-[2rem] border border-[#d8c6a2] bg-[#f5ead2] p-5 shadow-[0_24px_70px_-56px_rgba(31,26,22,0.35)] md:p-8">
      <div className="max-w-3xl">
        <span className="rounded-full border border-[#d8c6a2] bg-[#fff8ec] px-3 py-1 text-[10px] font-bold uppercase tracking-[0.18em] text-[#695f54]">Real printed book photos</span>
        <h3 className="mt-4 font-serif text-3xl font-medium leading-tight text-[#1f1a16] md:text-4xl">Softcover and hardcover, in hand</h3>
        <p className="mt-3 text-sm leading-6 text-[#695f54] md:text-base md:leading-7">
          These photos show actual softcover and casewrap hardcover books we printed. They give a feel for the covers and interior pages; each new book has its own artwork and customer proof before printing.
        </p>
      </div>
      <div className="mt-7 grid gap-5 lg:grid-cols-3">
        {physicalBookPhotos.map((book) => (
          <article key={book.title} className="overflow-hidden rounded-2xl border border-[#d8c6a2] bg-[#fff8ec]">
            <div className="p-4">
              <span className="rounded-full bg-[#1f1a16] px-3 py-1 text-[10px] font-bold uppercase tracking-[0.18em] text-[#fff8ec]">{book.edition}</span>
              <h4 className="mt-3 font-serif text-xl font-semibold leading-tight text-[#1f1a16]">{book.title}</h4>
            </div>
            <div className="grid gap-3 px-4 pb-4 sm:grid-cols-2 lg:grid-cols-1">
              {book.photos.map((photo) => (
                <figure key={photo.image} className="overflow-hidden rounded-xl border border-[#d8c6a2] bg-[#f5ead2]">
                  <img src={photo.image} alt={photo.imageAlt} className="aspect-[4/3] w-full object-contain" loading="lazy" />
                  <figcaption className="bg-[#fff8ec] px-3 py-2 text-xs font-semibold uppercase tracking-[0.12em] text-[#695f54]">{photo.title}</figcaption>
                </figure>
              ))}
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}

function SampleCard({ tag, title, copy, tone, image }: (typeof sampleBooks)[number]) {
  const colors = tone === 'hardcover' ? 'from-[#5b6047] to-[#9d8260]' : tone === 'softcover' ? 'from-[#b96b5f] to-[#dfb286]' : 'from-[#705d87] to-[#b59aca]';
  return (
    <article className="overflow-hidden rounded-2xl border border-[#d8c6a2] bg-[#fff8ec] shadow-[0_20px_60px_-50px_rgba(31,26,22,0.35)]">
      <div className={cx('h-64 bg-gradient-to-br', colors)}>
        <img src={image} alt={`${title} proof example`} className="h-full w-full object-cover" />
      </div>
      <div className="p-6">
        <div className="mb-2 text-[10px] font-bold uppercase tracking-[0.22em] text-[#a64c4c]">{tag}</div>
        <h3 className="font-serif text-2xl font-semibold leading-tight">{title}</h3>
        <p className="mt-3 text-sm leading-6 text-[#695f54]">{copy}</p>
      </div>
    </article>
  );
}

function PrivacyBand() {
  return (
    <section className="mx-auto max-w-6xl px-5 pt-12 pb-5 md:px-8 md:pt-16 md:pb-6">
      <div className="grid gap-5 rounded-3xl border border-[#d8c6a2] bg-[#f5ead2] p-7 md:grid-cols-3 md:p-10">
        {[
          ['Order-focused handling', 'Your photo and details are used to create and support your order. Service providers may process them as described in our Privacy Policy.'],
          ['Proof before print', 'You see the story and art first. We only print once you approve.'],
          ['Small-team care', 'If the photo, name, or story tone feels wrong, we fix it before fulfillment.'],
        ].map(([title, body]) => (
          <div key={title}>
            <h3 className="mb-2 font-serif text-2xl font-semibold">{title}</h3>
            <p className="text-sm leading-6 text-[#695f54]">{body}</p>
          </div>
        ))}
      </div>
    </section>
  );
}

function ReviewsSection() {
  const reviews = [
    ['“It felt like an heirloom, not a novelty gift.”', 'Aunt shopping for a 6-year-old'],
    ['“The approval step made me comfortable ordering a printed copy.”', 'Parent preview tester'],
    ['“The story actually sounded like our kid.”', 'Grandparent gift buyer'],
  ];
  return (
    <section className="mx-auto max-w-6xl px-5 py-16 md:px-8">
      <SectionHeader eyebrow="Parent-friendly" title="Built for gifts that have to feel right." centered />
      <div className="grid gap-5 md:grid-cols-3">
        {reviews.map(([quote, by]) => (
          <article key={quote} className="rounded-2xl border border-[#d8c6a2] bg-[#fff8ec] p-6">
            <div className="mb-4 text-[#c9963b]">★★★★★</div>
            <p className="font-serif text-2xl leading-tight">{quote}</p>
            <p className="mt-5 text-xs uppercase tracking-[0.18em] text-[#695f54]">{by}</p>
          </article>
        ))}
      </div>
    </section>
  );
}

function PricingPreviewSection() {
  return (
    <section id="pricing" className="bg-[#fff8ec]/45 pt-6 pb-20 md:pt-8 md:pb-20">
      <div className="mx-auto max-w-6xl px-5 md:px-8">
        <SectionHeader eyebrow="Pricing" title="One book. Three ways to hold it." sub="Same hand-edited story and full-color illustrations in all formats. Physical books include US shipping." centered />
        <TierCards />
        <div className="mt-8 text-center"><GhostCta href="/#pricing">Compare all options</GhostCta></div>
      </div>
    </section>
  );
}

function TierCards() {
  return (
    <div className="grid gap-5 md:grid-cols-3">
      {tiers.map((tier) => <TierCard key={tier.id} tier={tier} />)}
    </div>
  );
}

function TierCard({ tier }: { tier: Tier }) {
  return (
    <article className={cx('relative min-w-0 rounded-2xl border bg-[#fff8ec] p-6 shadow-[0_20px_60px_-50px_rgba(31,26,22,0.35)] min-[375px]:p-7', tier.featured ? 'border-[#a64c4c] ring-4 ring-[#a64c4c]/10' : 'border-[#d8c6a2]')}>
      {tier.badge && <div className="absolute right-5 top-5 rounded-full bg-[#a64c4c] px-3 py-1 text-[10px] font-bold uppercase tracking-[0.16em] text-white">{tier.badge}</div>}
      <h3 className={cx('font-serif text-3xl font-semibold', tier.badge && 'pr-24 min-[375px]:pr-28')}>{tier.name}</h3>
      <p className="mt-2 text-sm text-[#695f54]">{tier.sub}</p>
      <div className="my-7 flex items-end gap-1">
        <span className="font-serif text-5xl leading-none min-[375px]:text-6xl">${tier.price}</span>
        <span className="pb-2 text-sm text-[#695f54]">/ book</span>
      </div>
      <p className="min-h-20 text-sm leading-6 text-[#695f54]">{tier.blurb}</p>
      <div className="mt-7"><PrimaryCta href={`/checkout?format=${tier.id === 'softcover' ? 'classic' : tier.id === 'hardcover' ? 'premium' : 'digital'}`}>Choose {tier.id}</PrimaryCta></div>
    </article>
  );
}

function SeasonalCallout() {
  const fathersDay = getFathersDayCountdown();
  return (
    <section className="mx-auto max-w-6xl px-5 py-16 md:px-8">
      <div className="grid items-center gap-8 rounded-3xl border border-[#d8c6a2] bg-[#fff8ec] p-7 md:grid-cols-[1fr_0.8fr] md:p-10">
        <div>
          <div className="mb-3 text-[11px] font-bold uppercase tracking-[0.24em] text-[#a64c4c]">Gift-ready options</div>
          <h2 className="font-serif text-4xl font-medium leading-tight md:text-5xl">A personalized book with no blind print order.</h2>
          <p className="mt-4 text-base leading-7 text-[#695f54]">We email your digital proof first, {HOME_PROOF_ESTIMATE}. {PROOF_REVIEW_ASSURANCE} {PROOF_VOLUME_NOTE} The full Digital PDF comes with it — no printing or shipping step.</p>
          <p className="mt-3 text-sm leading-6 text-[#695f54]">Want a printed keepsake too? Add a softcover or hardcover as an optional upgrade. {HOME_PRINT_HOLD} Carrier timing can vary.</p>
          <p className="mt-3 text-sm font-medium leading-6 text-[#1f1a16]">Every order includes a full digital proof before anything prints, your own page-by-page review, and no blind hardcover order.</p>
          <div className="mt-6 flex flex-col gap-3 sm:flex-row sm:items-center">
            <PrimaryCta href="/checkout?format=digital" size="md">Start the digital book</PrimaryCta>
            <GhostCta href="/#pricing">Compare digital &amp; print</GhostCta>
          </div>
          {fathersDay.tier !== 'past-event' && (
            <div className="mt-5">
              <FathersDayBadge countdown={fathersDay} />
            </div>
          )}
        </div>
        <div className="rounded-2xl bg-[#f5ead2] p-6 text-center">
          <div className="mb-3 text-xs uppercase tracking-[0.2em] text-[#a64c4c]">Delivery timing</div>
          <h3 className="font-serif text-3xl">Digital is fastest. Print is optional.</h3>
          <p className="mt-3 text-sm leading-6 text-[#695f54]">Your proof arrives with the full Digital PDF — no shipping step at all. {PRINT_TIMING_AFTER_APPROVAL} Printed-book arrival dates are estimates and are not guaranteed.</p>
        </div>
      </div>
    </section>
  );
}

function FaqSection() {
  return (
    <section id="faq" className="mx-auto max-w-4xl px-5 py-20 md:px-8">
      <SectionHeader eyebrow="FAQ" title="The details parents ask before ordering." centered />
      <div className="space-y-4">
        {PUBLIC_HOME_FAQS.map(([q, a]) => (
          <details key={q} className="group rounded-2xl border border-[#d8c6a2] bg-[#fff8ec] p-6" open={q === PUBLIC_HOME_FAQS[0][0]}>
            <summary className="cursor-pointer list-none font-serif text-2xl font-semibold text-[#1f1a16] marker:hidden">{q}<span className="float-right text-[#a64c4c] group-open:rotate-45">+</span></summary>
            <p className="mt-4 text-sm leading-6 text-[#695f54]">{a}</p>
          </details>
        ))}
      </div>
    </section>
  );
}

function FinalCta() {
  return (
    <section className="px-5 py-20 md:px-8">
      <div className="mx-auto max-w-5xl rounded-[2rem] bg-[#1f1a16] px-6 py-14 text-center text-[#fff8ec] md:px-12">
        <div className="mb-3 text-[11px] font-bold uppercase tracking-[0.24em] text-[#e2c889]">Ready when you are</div>
        <h2 className="font-serif text-4xl font-medium leading-tight md:text-6xl">Start with a name and a photo or a written description. We&apos;ll handle the story.</h2>
        <p className="mx-auto mt-5 max-w-2xl text-base leading-7 text-[#e7dcc8]">Create the first version now, approve the proof later, and turn it into a digital book, softcover, or hardcover keepsake.</p>
        <div className="mt-8"><a href="/checkout" className="inline-flex rounded-full bg-[#fff8ec] px-8 py-4 text-sm font-semibold uppercase tracking-[0.14em] text-[#1f1a16]">Start your book</a></div>
      </div>
    </section>
  );
}

export function EditorialPricingPage() {
  return (
    <EditorialPageShell active="pricing">
      <section className="mx-auto max-w-6xl px-5 py-16 md:px-8 md:py-24">
        <SectionHeader eyebrow="Pricing" title="One book. Three ways to hold it." sub={`Digital $19, Classic softcover $39, Premium hardcover $64. US shipping included for printed books. ${HOME_PROOF_ESTIMATE_SENTENCE} ${PRINT_TIMING_AFTER_APPROVAL}`} centered />
        <TierCards />
        <div className="mt-12 overflow-x-auto rounded-2xl border border-[#d8c6a2] bg-[#fff8ec]">
          <div className="grid min-w-[560px] grid-cols-[1.3fr_repeat(3,0.8fr)] border-b border-[#d8c6a2] bg-[#f5ead2] text-sm font-semibold text-[#1f1a16]">
            <div className="p-4">Feature</div><div className="p-4 text-center">Digital</div><div className="p-4 text-center">Softcover</div><div className="p-4 text-center">Hardcover</div>
          </div>
          {comparisonRows.map(([feature, digital, softcover, hardcover]) => (
            <div key={String(feature)} className="grid min-w-[560px] grid-cols-[1.3fr_repeat(3,0.8fr)] border-b border-[#eadfc7] text-sm last:border-b-0">
              <div className="p-4 text-[#1f1a16]">{feature}</div>
              {[digital, softcover, hardcover].map((v, idx) => <div key={idx} className="p-4 text-center text-[#695f54]">{v === true ? '✓' : v === false ? '—' : v}</div>)}
            </div>
          ))}
        </div>
      </section>
      <FinalCta />
    </EditorialPageShell>
  );
}

export function EditorialFathersDayPage() {
  const fathersDay = getFathersDayCountdown();
  return (
    <EditorialPageShell>
      <section className="relative overflow-hidden">
        <div className="absolute inset-0 opacity-60 [background:radial-gradient(circle_at_20%_10%,#fff4d6_0,transparent_32%),radial-gradient(circle_at_80%_0,#ead8b8_0,transparent_28%)]" />
        <div className="relative mx-auto grid max-w-6xl items-center gap-10 px-5 py-16 md:grid-cols-[1fr_0.9fr] md:px-8 md:py-24">
          <div>
            <div className="mb-5 inline-flex rounded-full border border-[#d8c6a2] bg-[#fff8ec]/65 px-4 py-2 text-[11px] font-bold uppercase tracking-[0.22em] text-[#695f54]">
              Personalized gift book
            </div>
            <h1 className="max-w-3xl font-serif text-[clamp(3rem,7vw,6.8rem)] font-medium leading-[0.88] tracking-[-0.04em] text-[#1f1a16]">
              A story from them, ready for someone they love.
            </h1>
            <p className="mt-7 max-w-xl text-lg leading-8 text-[#695f54] md:text-xl">
              Start with your child&apos;s photo, interests, and an optional 30-second voice note. We turn it into a personalized proof book you approve before anything prints.
            </p>
            <div className="mt-8 flex flex-col gap-3 sm:flex-row">
              <PrimaryCta href="/checkout?format=digital" size="lg">
                Start the digital book
              </PrimaryCta>
              <GhostCta href="/samples">See the proof sample</GhostCta>
            </div>
            {fathersDay.tier !== 'past-event' && (
              <div className="mt-4">
                <FathersDayBadge countdown={fathersDay} />
              </div>
            )}
          </div>
          <div className="rounded-3xl border border-[#d8c6a2] bg-[#fff8ec] p-5 shadow-[0_24px_70px_-58px_rgba(36,25,20,0.65)]">
            <img
              src="/assets/lukas-watercolor-dino-cover.jpg"
              alt="Watercolor personalized dinosaur proof cover"
              className="aspect-[4/5] w-full rounded-2xl object-cover object-[30%_55%]"
            />
            <p className="mt-4 text-sm leading-6 text-[#695f54]">
              Digital PDF is the fastest gift route: the full file arrives with the proof email, with no printing or shipping step. Printed softcover and hardcover books are optional upgrades that ship after proof approval.
            </p>
          </div>
        </div>
      </section>
      <SeasonalCallout />
      <SamplePreviewSection />
      <FaqSection />
      <FinalCta />
    </EditorialPageShell>
  );
}

export function EditorialAboutPage() {
  return (
    <EditorialPageShell>
      <section className="mx-auto max-w-4xl px-5 py-16 md:px-8 md:py-24">
        <div className="mb-4 text-[11px] font-bold uppercase tracking-[0.24em] text-[#a64c4c]">About HeroStoryBooks</div>
        <h1 className="font-serif text-5xl font-medium leading-tight text-[#1f1a16] md:text-7xl">A small team making proof-first keepsake books.</h1>
        <div className="mt-8 space-y-5 text-base leading-8 text-[#695f54]">
          <p>
            HeroStoryBooks is built by a small independent team in Chicago. We make personalized children&apos;s books for adults buying gifts for children: parents, grandparents, relatives, and family friends.
          </p>
          <p>
            The core promise is simple: you never blindly send a custom book to print. Every order starts with the child&apos;s name, photo, story details, and optional voice note, then we prepare a digital proof for review before any physical copy is printed.
          </p>
          <p>
            We use AI-assisted illustration as a production tool, and you see a full proof of every page before anything is printed. Uploaded child photos and optional voice notes are used to create and support the requested order; service providers may process them as described in our Privacy Policy. We do not use them for voice cloning.
          </p>
        </div>
        <div className="mt-10 rounded-2xl border border-[#d8c6a2] bg-[#fff8ec] p-6">
          <h2 className="font-serif text-2xl font-semibold text-[#1f1a16]">Questions before ordering?</h2>
          <p className="mt-2 text-sm leading-6 text-[#695f54]">
            Email <a className="font-semibold text-[#a64c4c]" href="mailto:support@herostorybooks.com">support@herostorybooks.com</a>. We&apos;d rather answer a timing, photo, or proof question before you pay than leave you guessing.
          </p>
        </div>
      </section>
    </EditorialPageShell>
  );
}

export function EditorialSamplesPage() {
  return (
    <EditorialPageShell active="sample">
      <section className="mx-auto max-w-6xl px-5 pt-12 md:px-8 md:pt-16">
        <h1 className="max-w-4xl font-serif text-5xl font-medium leading-tight md:text-6xl">Sample personalized story books</h1>
      </section>
      <RealBookVideos />
      <section className="mx-auto max-w-6xl px-5 py-16 md:px-8 md:py-24">
        <SectionHeader eyebrow="Samples" title="A closer look inside personalized adventures." sub="Selected story pages and photos of real printed books show the art, page design, and softcover and hardcover formats. Every new paid book still receives its own proof and approval pass before delivery or print." centered />
        <p className="mx-auto mb-8 max-w-2xl text-center text-sm leading-7 text-[#695f54]">
          Choosing a book for someone special? Browse <Link href="/gifts" className="font-semibold text-[#8f3f3f] underline decoration-[#d8c6a2] underline-offset-4">personalized storybook gift ideas</Link>.
        </p>
        <ShowcaseGallery />
        <div className="mt-14">
          <PhysicalBookPhotoSection />
        </div>
        <div className="mt-14">
          <SectionHeader eyebrow="More sample art" title="A dinosaur book example." sub="Additional artwork from the printed dinosaur softcover shows another theme direction and how interior story pages can look in a finished book." />
        </div>
        <div className="grid items-start gap-8 md:grid-cols-[0.9fr_1.1fr]">
          <div className="rounded-3xl border border-[#d8c6a2] bg-[#fff8ec] p-6 shadow-[0_20px_60px_-50px_rgba(31,26,22,0.35)]">
            <div className="mx-auto max-w-[320px] [perspective:1200px]">
              <div className="relative origin-left overflow-hidden rounded-xl bg-[#fff8ec] shadow-2xl ring-1 ring-[#d8c6a2] [transform:rotateY(-10deg)_rotateZ(-1deg)]">
                {/* Was hsb-lukas-print-front-cover.jpg, which exposed
                    "Made for Lukas Kaplun" as the cover subtitle.
                    Replaced with the watercolor dinosaur cover that
                    shows the child + dinosaurs without any real
                    customer surname on the artwork. */}
                <img
                  src="/assets/lukas-watercolor-dino-cover.jpg"
                  alt="Watercolor dinosaur cover proof — child with a friendly T-Rex"
                  className="aspect-[4/5] h-full w-full object-cover object-[30%_55%]"
                />
                <div className="absolute inset-y-0 left-0 w-7 bg-gradient-to-r from-black/18 to-transparent" aria-hidden="true" />
                <div className="absolute inset-y-0 right-0 w-4 bg-white/30" aria-hidden="true" />
              </div>
            </div>
            <p className="mt-5 text-center text-xs leading-5 text-[#695f54]">A watercolor dinosaur cover proof, displayed as a book-style mockup. Every new order still receives its own proof and approval pass.</p>
          </div>
          <div className="space-y-5">
            {/* Was hsb-lukas-print-cover-wrap.jpg, the front-and-back
                production cover wrap — which exposed "Made for Lukas
                Kaplun" on the front face AND "With Love from Alexy
                Kaplun & Michelle Kim" on the back face. Replaced with
                the bedtime illustration proof. We lose the
                "production-artifact" framing for the lead figure, but
                we keep the child-visible, no-surname rule intact.
                Real production artifacts still appear lower on this
                page as "inside the book" interior proofs. */}
            <figure className="overflow-hidden rounded-2xl border border-[#d8c6a2] bg-[#fff8ec] p-3 shadow-[0_20px_60px_-50px_rgba(31,26,22,0.35)]">
              {/* Bedtime hero figure crop tightened from 16:10 → 4:3 so
                  the child reading on the bed isn't letterboxed off the
                  top edge. object-position center-top keeps the lamp +
                  dream bubble in frame instead of cropping them. */}
              <img
                src="/assets/lukas-dino-bedtime-proof.jpg"
                alt="Bedtime illustration proof — child reading the book with a dinosaur dream above the lamp"
                className="aspect-[4/3] w-full rounded-xl object-cover object-[50%_30%]"
                loading="lazy"
              />
              <figcaption className="mt-3 px-2 text-center text-xs leading-5 text-[#695f54]">
                A bedtime illustration proof from the watercolor direction. Illustration only — no real customer details shown on the artwork.
              </figcaption>
            </figure>
            {/* Supporting-proof grid — three real interior pages from
                the Lukas print order. lukas-watercolor-adventure-page.jpg
                was removed in the 2026-05-19 launch round: weak Lukas
                likeness (kneeling, far from camera, indistinct face),
                no story-text context, and read as disconnected from the
                proofed book. No replacement asset substituted; per the
                rule "remove the tile rather than show weak art." Grid
                drops to sm:grid-cols-3 so the row stays balanced. */}
            {/* Interior-proof grid. Square crops biased upward
                (object-position 50% 35%) so the child's face / upper
                body stays in frame on each tile instead of being
                clipped by the centered crop default. */}
            <div className="grid gap-4 sm:grid-cols-3">
              {[
                ['/assets/hsb-lukas-print-story-07.jpg', 'Interior page from a real Lukas-book order — dinosaur story page'],
                ['/assets/hsb-lukas-print-story-16.jpg', 'Interior page from a real Lukas-book order — two sides of the hero'],
                ['/assets/hsb-lukas-print-story-21.jpg', 'Interior page from a real Lukas-book order — story spread'],
              ].map(([src, alt]) => (
                <img
                  key={src}
                  src={src}
                  alt={alt}
                  className="aspect-square w-full rounded-2xl border border-[#d8c6a2] bg-[#fff8ec] object-cover object-[50%_35%]"
                  loading="lazy"
                />
              ))}
            </div>
          </div>
        </div>
        <div className="mx-auto mt-10 max-w-5xl space-y-5">
          {lukasStorySnippets.map(({ page, title, body, image, imageAlt }) => (
            <article key={page} className="grid overflow-hidden rounded-2xl border border-[#d8c6a2] bg-[#fff8ec] shadow-[0_20px_60px_-52px_rgba(31,26,22,0.35)] md:grid-cols-[0.92fr_1fr]">
              <img
                src={image}
                alt={imageAlt}
                className="aspect-[4/3] h-full w-full object-cover object-[50%_35%] md:aspect-auto"
                loading="lazy"
              />
              <div className="relative p-7">
                <div className="absolute right-5 top-5 font-serif text-sm italic text-[#9a8d7b]">— {page} —</div>
                <h3 className="pr-16 font-serif text-3xl font-semibold">{title}</h3>
                <p className="mt-4 text-base leading-8 text-[#695f54]">{body}</p>
              </div>
            </article>
          ))}
        </div>
        <div className="mt-12 grid gap-5 md:grid-cols-3">
          {sampleBooks.map((book) => <SampleCard key={book.title} {...book} />)}
        </div>
      </section>
      <FinalCta />
    </EditorialPageShell>
  );
}