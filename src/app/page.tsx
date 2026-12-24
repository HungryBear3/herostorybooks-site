import { Suspense } from 'react';
import { EditorialHomePage, VerifiedRatings } from '@/components/editorial-site';
import { PublicStructuredData } from '@/components/public-structured-data';
import { publicRatings } from '@/lib/reader-core';
import { runtimeStore } from '@/lib/reader-store';
import type { Metadata } from 'next';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  other: { 'business-profile-verification': '6LQL83BH2H4PYf4ySm0RO2oxfFv2XGUK98IXf7yYRto' },
  title: 'Personalized Story Books for Children | HeroStoryBooks',
  description: 'Create a personalized keepsake storybook where your child becomes the hero.',
  alternates: { canonical: '/' },
  openGraph: {
    title: 'Hero Story Books',
    description: 'Create a personalized keepsake storybook where your child becomes the hero.',
    url: 'https://herostorybooks.com',
    siteName: 'HeroStoryBooks',
    images: [
      {
        url: '/assets/og-social-share.png',
        width: 1200,
        height: 630,
        alt: 'HeroStoryBooks social share image',
      },
    ],
    locale: 'en_US',
    type: 'website',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'Hero Story Books',
    description: 'Personalized storybooks that turn your child into the hero of their own keepsake adventure.',
    images: ['/assets/og-social-share.png'],
  },
};

// Server only: the store stays here and only bare scores reach the markup.
async function ReaderRatings() {
  const ratings = await publicRatings(process.env.HSB_READER_PUBLIC_ENABLED, runtimeStore);
  return <VerifiedRatings ratings={ratings} />;
}

export default async function HomePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const q = await searchParams;
  const trip = q.utm_source === 'openai' && q.utm_medium === 'cpc' && q.utm_campaign === '2026-12-gifts.v1' && q.utm_content === 'text-a';
  return (
    <>
      <PublicStructuredData />
      <EditorialHomePage
        trip={trip}
        ratings={process.env.HSB_READER_PUBLIC_ENABLED === 'true' ? <Suspense fallback={null}><ReaderRatings /></Suspense> : null}
      />
    </>
  );
}
