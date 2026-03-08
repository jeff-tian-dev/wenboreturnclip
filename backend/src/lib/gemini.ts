// Server-side Gemini client (API key stays on server)

import { logger } from './logger';
import type { ConditionAssessment, ConditionClass, RefundDecision, Order, LineItem, ReturnPolicy } from '@/types';

const API_KEY = process.env.GEMINI_API_KEY || '';
const BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent';

export function isGeminiConfigured(): boolean {
    return Boolean(API_KEY);
}

// ── Image fetching ─────────────────────────────────────────────────────────────

async function fetchImagePart(url: string): Promise<{ inlineData: { mimeType: string; data: string } } | null> {
    try {
        const resp = await fetch(url, { signal: AbortSignal.timeout(8000) });
        if (!resp.ok) return null;
        const contentType = resp.headers.get('content-type') || 'image/jpeg';
        const mimeType = contentType.split(';')[0].trim();
        const buffer = await resp.arrayBuffer();
        const data = Buffer.from(buffer).toString('base64');
        return { inlineData: { mimeType, data } };
    } catch (err) {
        logger.warn('Failed to fetch image for Gemini', { url, error: String(err) });
        return null;
    }
}

// ── Condition analysis ─────────────────────────────────────────────────────────

const VISION_PROMPT = `You are a product return condition inspector. Examine the provided evidence photos carefully.

Classify the item into exactly one condition class:
- "mint": No visible damage, stains, or wear. Looks new or like-new.
- "shipment_damage": Damage consistent with shipping/transit (crushed corners, dents, tears from handling). Item may still be functional.
- "heavy_damage": Significant damage from use, abuse, or mishandling beyond normal wear. Broken parts, major stains, structural damage.
- "unknown": Image quality is too poor, images are missing, or condition cannot be determined.

Respond ONLY with valid JSON — no markdown, no explanation, no code fences:
{
  "condition_class": "mint"|"shipment_damage"|"heavy_damage"|"unknown",
  "returnable": true|false,
  "confidence": <0.0-1.0>,
  "overall_quality_score": <0-100>,
  "issues_detected": ["<concise issue description>"],
  "reason_summary": "<1-2 sentence plain-English summary of findings>",
  "recommended_action": "full_refund"|"partial_refund"|"exchange"|"denied"|"manual_review"
}`;

function fallbackAssessment(reason: string): ConditionAssessment {
    return {
        overallQualityScore: 50,
        categoryScores: [
            { category: 'damage', score: 50, notes: 'Could not assess' },
            { category: 'wear', score: 50, notes: 'Could not assess' },
            { category: 'cleanliness', score: 50, notes: 'Could not assess' },
            { category: 'completeness', score: 50, notes: 'Could not assess' },
        ],
        issues: [],
        confidence: 0,
        analysisTimestamp: new Date().toISOString(),
        conditionClass: 'unknown',
        returnable: true,
        reasonSummary: 'AI analysis unavailable — manual review required.',
        recommendedAction: 'manual_review',
        aiMode: 'fallback',
        fallbackReason: reason,
    };
}

function conditionClassToScore(cls: ConditionClass): number {
    switch (cls) {
        case 'mint': return 92;
        case 'shipment_damage': return 60;
        case 'heavy_damage': return 20;
        case 'unknown': return 50;
    }
}

function defaultCategoryScores(cls: ConditionClass): ConditionAssessment['categoryScores'] {
    const base = conditionClassToScore(cls);
    return [
        { category: 'damage', score: cls === 'mint' ? 97 : cls === 'shipment_damage' ? 55 : 15 },
        { category: 'wear', score: cls === 'mint' ? 95 : cls === 'shipment_damage' ? 65 : 25 },
        { category: 'cleanliness', score: base, notes: undefined },
        { category: 'completeness', score: cls === 'heavy_damage' ? 40 : 90 },
    ];
}

/**
 * Analyze item condition from image URLs using Gemini Vision
 */
export async function analyzeCondition(imageUrls: string[]): Promise<ConditionAssessment> {
    if (!isGeminiConfigured()) {
        logger.warn('Gemini not configured, returning fallback assessment');
        return fallbackAssessment('GEMINI_API_KEY not set');
    }

    if (imageUrls.length === 0) {
        return fallbackAssessment('No evidence images provided');
    }

    try {
        // Fetch images as base64 in parallel (skip failed ones)
        const imageParts = (
            await Promise.all(imageUrls.slice(0, 5).map(fetchImagePart))
        ).filter((p): p is NonNullable<typeof p> => p !== null);

        if (imageParts.length === 0) {
            return fallbackAssessment('All image fetches failed');
        }

        const parts: unknown[] = [
            { text: VISION_PROMPT },
            ...imageParts,
        ];

        const response = await fetch(`${BASE_URL}?key=${API_KEY}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                contents: [{ parts }],
                generationConfig: { temperature: 0.1, maxOutputTokens: 512 },
            }),
        });

        if (!response.ok) {
            const errText = await response.text();
            logger.error('Gemini Vision API error', { status: response.status, body: errText });
            return fallbackAssessment(`Gemini API ${response.status}`);
        }

        const data = await response.json();
        const text: string = data?.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
        if (!text) return fallbackAssessment('Empty Gemini response');

        // Strip any accidental markdown fences
        const cleaned = text.replace(/```(?:json)?\n?/g, '').trim();
        const parsed = JSON.parse(cleaned);

        const conditionClass: ConditionClass = parsed.condition_class ?? 'unknown';
        const confidence: number = parsed.confidence ?? 0;
        const overallQualityScore: number = parsed.overall_quality_score ?? conditionClassToScore(conditionClass);

        const issues = (parsed.issues_detected ?? []).map((desc: string, i: number) => ({
            id: `issue_${i + 1}`,
            category: 'damage' as const,
            severity: conditionClass === 'heavy_damage' ? 'major' as const : 'minor' as const,
            description: desc,
        }));

        logger.info('Gemini Vision assessment complete', { conditionClass, confidence, overallQualityScore });

        return {
            overallQualityScore,
            categoryScores: defaultCategoryScores(conditionClass),
            issues,
            confidence,
            analysisTimestamp: new Date().toISOString(),
            conditionClass,
            returnable: parsed.returnable ?? conditionClass !== 'heavy_damage',
            reasonSummary: parsed.reason_summary ?? '',
            recommendedAction: parsed.recommended_action ?? 'manual_review',
            aiMode: 'gemini',
        };
    } catch (err) {
        logger.error('Gemini Vision analysis failed', { error: String(err) });
        return fallbackAssessment(String(err));
    }
}

// ── Refund decision ────────────────────────────────────────────────────────────

/**
 * Deterministic refund decision based on condition class + policy.
 * Optionally polishes explanation with a Gemini text call.
 */
export async function getRefundDecision(
    order: Order,
    item: LineItem,
    reason: string,
    policy: ReturnPolicy,
    assessment: ConditionAssessment
): Promise<RefundDecision> {
    const daysSincePurchase = Math.floor(
        (Date.now() - new Date(order.purchaseDate).getTime()) / (1000 * 60 * 60 * 24)
    );
    const withinWindow = daysSincePurchase <= (policy.returnWindowDays ?? 30);
    const cls = assessment.conditionClass ?? 'unknown';
    const confidence = assessment.confidence ?? 0;

    // ── Deterministic mapping ──
    let decision: RefundDecision['decision'];
    let refundAmount: number;
    let explanation: string;

    if (!withinWindow) {
        decision = 'denied';
        refundAmount = 0;
        explanation = `Return window expired (${daysSincePurchase} days since purchase; policy allows ${policy.returnWindowDays} days).`;
    } else if (cls === 'mint') {
        decision = 'full_refund';
        refundAmount = item.price;
        explanation = 'Item is in mint/like-new condition. Full refund approved.';
    } else if (cls === 'shipment_damage') {
        decision = 'full_refund';
        refundAmount = item.price;
        explanation = 'Damage is consistent with shipping/transit. Full refund approved; merchant can file a carrier claim.';
    } else if (cls === 'heavy_damage') {
        if (confidence >= 0.80) {
            decision = 'denied';
            refundAmount = 0;
            explanation = 'Item shows heavy damage beyond normal wear. Return denied per policy.';
        } else {
            // Low confidence — partial refund + manual review
            const fee = item.price * ((policy.restockingFeePercent ?? 20) / 100);
            decision = 'partial_refund';
            refundAmount = item.price - fee;
            explanation = `Possible heavy damage detected (confidence ${Math.round(confidence * 100)}% — below threshold). Partial refund issued; recommend manual inspection.`;
        }
    } else {
        // unknown or low confidence
        const fee = item.price * ((policy.restockingFeePercent ?? 20) / 100);
        decision = 'partial_refund';
        refundAmount = item.price - fee;
        explanation = 'Item condition could not be determined automatically. Partial refund issued pending manual review.';
    }

    // Optional: polish explanation with Gemini text (non-blocking, best-effort)
    if (isGeminiConfigured() && cls !== 'unknown' && assessment.aiMode === 'gemini') {
        try {
            const polishPrompt = `Rewrite this refund decision explanation in 1-2 friendly, professional sentences for a merchant dashboard. Keep the decision intact.

Decision: ${decision}
Current explanation: ${explanation}
Item: ${item.title} ($${item.price.toFixed(2)})
Return reason: ${reason}
Condition: ${cls} (confidence: ${Math.round(confidence * 100)}%)
AI summary: ${assessment.reasonSummary ?? ''}`;

            const resp = await fetch(`${BASE_URL}?key=${API_KEY}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    contents: [{ parts: [{ text: polishPrompt }] }],
                    generationConfig: { temperature: 0.4, maxOutputTokens: 150 },
                }),
                signal: AbortSignal.timeout(6000),
            });
            if (resp.ok) {
                const d = await resp.json();
                const polished = d?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
                if (polished) explanation = polished;
            }
        } catch {
            // Non-critical — keep deterministic explanation
        }
    }

    const restockingFee = decision === 'partial_refund' ? item.price - refundAmount : null;

    return {
        decision,
        refundAmount: parseFloat(refundAmount.toFixed(2)),
        originalAmount: item.price,
        restockingFee,
        explanation,
        policyViolations: withinWindow ? [] : [`Return window exceeded by ${daysSincePurchase - (policy.returnWindowDays ?? 30)} days`],
        alternativeOptions: buildAlternativeOptions(item.price, decision),
    };
}

function buildAlternativeOptions(price: number, primaryDecision: string): RefundDecision['alternativeOptions'] {
    const options: RefundDecision['alternativeOptions'] = [];
    if (primaryDecision !== 'full_refund') {
        options.push({ id: 'opt_refund', type: 'refund_to_original', amount: price, description: 'Full refund to original payment method (requires manager approval)' });
    }
    options.push(
        { id: 'opt_credit', type: 'store_credit', amount: price, bonusAmount: price * 0.10, description: `Store credit with 10% bonus ($${(price * 1.10).toFixed(2)} total)` },
        { id: 'opt_exchange', type: 'exchange', amount: price, description: 'Exchange for different color/size' },
    );
    if (primaryDecision === 'denied') {
        options.push({ id: 'opt_partial', type: 'partial_refund', amount: price * 0.50, description: 'Goodwill partial refund (50%) — discretionary' });
    }
    return options;
}
