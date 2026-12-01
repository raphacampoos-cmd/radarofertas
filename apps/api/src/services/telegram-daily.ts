import { db } from '@radarofertas/db/client'
import { offers, stores } from '@radarofertas/db/schema'
import { desc, eq, and, gt, notInArray, sql } from 'drizzle-orm'
import { sendRawTelegram } from '../lib/telegram.js'
import { qualifiedOfferCondition } from '../lib/qualified-offer.js'

// IDs das ofertas já publicadas nesta sessão — evita repetir a mesma oferta
// no mesmo dia mesmo que o servidor reinicie (ficam na memória até restart)
const recentlyPostedIds = new Set<number>()

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

// Limpar histórico de publicações 1x por dia à meia-noite
// (para que o pool de ofertas "disponíveis" se renove todos os dias)
setInterval(() => {
  const now = new Date()
  if (now.getHours() === 0 && now.getMinutes() < 5) {
    recentlyPostedIds.clear()
    console.log('🔄 Telegram Daily: histórico de publicações limpo para o novo dia.')
  }
}, 5 * 60 * 1000) // verifica a cada 5 min

export interface DailyTelegramResult {
  ok: boolean
  offerId?: number
  title?: string
  store?: string
  reason?: string
}

/**
 * Procura uma das melhores ofertas ativas que ainda não foi publicada hoje
 * (priorizando campanha de Natal em dezembro) e envia-a para o canal do Telegram.
 */
export async function sendDailyOffer(
  slot: 'morning' | 'afternoon' | 'evening' | 'manual' = 'morning',
  minScore = 40,
  minDiscount = 0
): Promise<DailyTelegramResult> {
  console.log(`📢 Telegram Daily [${slot}]: a procurar a melhor oferta...`)

  try {
    const isDecember = new Date().getMonth() === 11
    const baseConditions = [
      eq(offers.status, 'active'),
      qualifiedOfferCondition(),
      gt(offers.dealScore, minScore.toFixed(2)),
    ]

    const queryConditions = [...baseConditions]
    if (recentlyPostedIds.size > 0) {
      queryConditions.push(notInArray(offers.id, [...recentlyPostedIds]))
    }

    const fetchCandidates = (conds: typeof baseConditions) =>
      db
        .select({
          id: offers.id,
          title: offers.title,
          titlePt: offers.titlePt,
          slug: offers.slug,
          priceCurrent: offers.priceCurrent,
          priceOriginal: offers.priceOriginal,
          discountPct: offers.discountPct,
          dealScore: offers.dealScore,
          imageUrl: offers.imageUrl,
          affiliateUrl: offers.affiliateUrl,
          couponCode: offers.couponCode,
          isMinHistoric: offers.isMinHistoric,
          campaign: offers.campaign,
          storeName: stores.name,
        })
        .from(offers)
        .leftJoin(stores, eq(offers.storeId, stores.id))
        .where(and(...conds))
        .orderBy(
          sql`CASE WHEN ${offers.campaign} ILIKE '%natal%' THEN 0 ELSE 1 END`,
          desc(offers.dealScore),
          desc(offers.discountPct)
        )
        .limit(25)

    let results = await fetchCandidates(queryConditions)
    let candidates = minDiscount > 0
      ? results.filter(o => Number(o.discountPct) >= minDiscount)
      : results

    if (candidates.length === 0 && recentlyPostedIds.size > 0) {
      console.log('🔄 Telegram Daily: Todas as ofertas foram publicadas. A reiniciar histórico...')
      recentlyPostedIds.clear()
      results = await fetchCandidates(baseConditions)
      candidates = minDiscount > 0
        ? results.filter(o => Number(o.discountPct) >= minDiscount)
        : results
    }

    if (candidates.length === 0) {
      console.log(`⚠️ Telegram Daily [${slot}]: Nenhuma oferta elegível encontrada.`)
      return { ok: false, reason: 'Nenhuma oferta elegível encontrada.' }
    }

    const topPool = candidates.slice(0, Math.min(10, candidates.length))
    const offer = topPool[Math.floor(Math.random() * topPool.length)]
    recentlyPostedIds.add(offer.id)

    const siteUrl = `https://radarofertas-psi.vercel.app/oferta/${offer.slug}`
    const natalUrl = 'https://radarofertas-psi.vercel.app/natal'
    const cupoesUrl = 'https://radarofertas-psi.vercel.app/cupoes'
    const discount = Number(offer.discountPct)
    const current = Number(offer.priceCurrent)
    const original = Number(offer.priceOriginal)
    const displayTitle = escapeHtml(offer.titlePt || offer.title)
    const storeDisplay = escapeHtml(offer.storeName || 'Loja Parceira')

    const isAmazon = Boolean(offer.storeName?.toLowerCase().includes('amazon') || offer.affiliateUrl?.includes('amazon'))

    let slotEmoji = '☀️'
    if (slot === 'afternoon') slotEmoji = '⚡'
    else if (slot === 'evening') slotEmoji = '🌙'
    else if (slot === 'manual') slotEmoji = '🎯'

    const dealEmoji = !isAmazon && Number(offer.dealScore) >= 80 ? '🔥🔥🔥' : !isAmazon && Number(offer.dealScore) >= 60 ? '🔥🔥' : '🔥'

    let text = isDecember
      ? `🎁 <b>ESPECIAL NATAL 2026</b> ${slotEmoji}\n`
      : `${slotEmoji} <b>OFERTA DO DIA</b> ${dealEmoji}\n`
    text += `\n📦 <b>${displayTitle}</b>\n\n`

    if (isAmazon) {
      text += `💰 Preço especial verificado na Amazon. Consulta o valor atualizado:\n`
    } else if (original > current && discount > 0) {
      text += `💰 <b>€${current.toFixed(2)}</b> <s>(antes €${original.toFixed(2)})</s>\n`
      text += `📉 Desconto: <b>-${Math.round(discount)}%</b>\n`
    } else {
      text += `💰 Preço: <b>€${current.toFixed(2)}</b>\n`
    }

    if (!isAmazon && offer.isMinHistoric) {
      text += `⚠️ <b>MÍNIMO HISTÓRICO</b> — nunca esteve tão barato!\n`
    }

    if (offer.couponCode) {
      text += `🎟️ Cupão: <code>${escapeHtml(offer.couponCode)}</code>\n`
    }

    text += `🏪 Loja: ${storeDisplay}\n`
    text += isAmazon
      ? `\n🛒 <a href="${siteUrl}">Ver preço atual na Amazon</a>\n`
      : `\n🛒 <a href="${siteUrl}">Ver Oferta e Histórico</a>\n`
    text += `\n🎁 <a href="${natalUrl}">Prendas de Natal</a> · 🎟️ <a href="${cupoesUrl}">Cupões Verificados</a>\n`
    text += `#PromocoesPT #Natal2026 #RadarOfertas`

    const imageForTelegram =
      offer.imageUrl && /\.(jpe?g|png|webp)(\?|$)/i.test(offer.imageUrl)
        ? offer.imageUrl
        : `https://radarofertas-psi.vercel.app/oferta/${offer.slug}/opengraph-image`

    const sent = await sendRawTelegram(text, imageForTelegram, 'HTML')
    if (!sent) {
      return { ok: false, offerId: offer.id, title: offer.titlePt || offer.title, reason: 'Falha ao enviar para a API do Telegram.' }
    }

    console.log(`✅ Telegram Daily [${slot}]: publicado — "${offer.title.slice(0, 50)}" (score: ${offer.dealScore}, -${Math.round(discount)}%)`)
    return {
      ok: true,
      offerId: offer.id,
      title: offer.titlePt || offer.title,
      store: offer.storeName || undefined,
    }
  } catch (err: any) {
    console.error(`❌ Telegram Daily [${slot}]: erro ao publicar:`, err)
    return { ok: false, reason: err?.message || 'Erro interno ao publicar no Telegram.' }
  }
}
