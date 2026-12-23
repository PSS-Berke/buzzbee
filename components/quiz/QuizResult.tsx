'use client';

import { useEffect, useRef } from 'react';
import Link from 'next/link';
import { ArrowRight, Check, RotateCcw } from 'lucide-react';
import { QuizResult as QuizResultType, productDetails } from '@/lib/quiz-logic';
import QuizEmailCapture from './QuizEmailCapture';
import StudioGoNudge from '@/components/studio-go/StudioGoNudge';
import WasPrice, { priceClass } from '@/components/product/WasPrice';
import { getProductBySlug } from '@/data/products';

interface QuizResultProps {
  result: QuizResultType;
  onRetake: () => void;
}

export default function QuizResult({ result, onRetake }: QuizResultProps) {
  const product = productDetails[result.product];
  const live = getProductBySlug(result.product);
  const headingRef = useRef<HTMLHeadingElement>(null);

  // Announce the result by moving focus to its heading when it appears
  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  // Clicks here are counted by a fixed name per button and nothing else. The
  // mattress and the firmness are worked out from answers about a person's body,
  // so neither goes into a name the site reports, nor into a link's "?" part.
  return (
    <div data-track-zone="quiz_result" className="text-center space-y-8">
      <div className="space-y-4">
        <span className="inline-block text-gold-dark font-medium tracking-[0.15em] uppercase text-sm">
          Your Perfect Match
        </span>
        <h2 ref={headingRef} tabIndex={-1} className="text-3xl md:text-4xl font-semibold text-navy">
          {result.headline}
        </h2>
        <p className="text-gray-600 max-w-xl mx-auto">{result.reason}</p>
      </div>

      <div className="bg-white rounded-2xl border border-gray-200 p-8 max-w-lg mx-auto shadow-lg">
        <div className="space-y-6">
          <div>
            <p className="text-sm text-gray-600 mb-1">We recommend</p>
            <h3 className="text-2xl font-bold text-navy">{product.name}</h3>
            <p className="text-gray-600">{product.tagline}</p>
          </div>

          {/* Firmness Recommendation */}
          <div className="bg-gold/10 rounded-xl p-4">
            <p className="text-sm text-gold-dark font-medium mb-1">Recommended Firmness</p>
            <p className="text-xl font-semibold text-navy">{result.recommendedFirmness}</p>
            <p className="text-sm text-gray-600 mt-1">{result.firmnessReason}</p>
          </div>

          {/* Best For Highlights */}
          {result.bestFor && result.bestFor.length > 0 && (
            <div>
              <p className="text-sm text-gray-600 mb-3">Best for</p>
              <div className="flex flex-wrap gap-2 justify-center">
                {result.bestFor.map((tag) => (
                  <span
                    key={tag}
                    className="px-3 py-1 bg-gold/10 text-gold-dark text-sm rounded-full"
                  >
                    {tag}
                  </span>
                ))}
              </div>
            </div>
          )}

          <div className={priceClass(live?.compareAtPrice, 'text-4xl font-bold text-coral', 'text-3xl font-light text-navy')}>
            From ${(live?.price ?? product.price).toLocaleString()}
            <WasPrice value={live?.compareAtPrice} />
            <span className="text-sm text-gray-600 ml-2">Queen</span>
          </div>

          <div className="space-y-2">
            {product.features.map((feature) => (
              <div key={feature} className="flex items-center gap-3 text-left">
                <Check className="w-5 h-5 text-gold flex-shrink-0" />
                <span className="text-gray-700">{feature}</span>
              </div>
            ))}
          </div>

          {/* CTAs */}
          <div className="space-y-3">
            <Link
              href={`/products/${result.product}`}
              data-track="quiz_result_shop"
              className="inline-flex items-center justify-center gap-2 w-full bg-gold hover:bg-gold-light text-navy font-semibold px-8 py-4 rounded-full transition-all hover:scale-105"
            >
              Shop Now
              <ArrowRight className="w-5 h-5" />
            </Link>
            <Link
              href={`/products/${result.product}`}
              data-track="quiz_result_details"
              className="inline-flex items-center justify-center gap-2 w-full border-2 border-navy text-navy font-semibold px-8 py-3 rounded-full hover:bg-navy hover:text-white transition-all"
            >
              See Pricing & Details
            </Link>
          </div>
        </div>
      </div>

      {/* The same offer for everyone, whatever the answers were. */}
      <div data-track="quiz_result_studio_go" className="max-w-lg mx-auto">
        <StudioGoNudge />
      </div>

      <QuizEmailCapture
        productSlug={result.product}
        productName={product.name}
        firmness={result.recommendedFirmness}
        headline={result.headline}
      />

      <button
        onClick={onRetake}
        className="inline-flex items-center gap-2 py-2 text-gray-600 hover:text-navy transition-colors"
      >
        <RotateCcw className="w-4 h-4" />
        <span>Retake Quiz</span>
      </button>
    </div>
  );
}
