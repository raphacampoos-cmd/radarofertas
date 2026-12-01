import { db } from '@radarofertas/db/client'
import { offers, stores } from '@radarofertas/db/schema'
import { desc, eq, and, gt, notInArray, sql } from 'drizzle-orm'
import { qualifiedOfferCondition } from '../lib/qualified-offer.js'
import { GoogleGenAI } from '@google/genai'

const recentlyPostedIds = new Set<number>()

// Limpar histórico à meia-noite
setInterval(() => {
  const now = new Date()
  if (now.getHours() === 0 && now.getMinutes() < 5) {
    recentlyPostedIds.clear()
    console.log('🔄 Facebook Bot: histórico limpo.')
  }
}, 5 * 60 * 1000)

function isLikelyImageUrl(url?: string | null): boolean {
  if (!url) return false
  if (/\.(jpe?g|png|webp|gif)(\?|$)/i.test(url)) return true
  return (
    url.includes('media-amazon.com/images/') ||
    url.includes('ui.awin.com/images/') ||
    url.includes('cdn.shopify.com/s/files/')
  )
}

export interface FacebookPostResult {
  ok: boolean
  postId?: string
  offerId?: number
  title?: string
  reason?: string
}

/**
 * Publica uma oferta na Página de Facebook oficial (sem link no corpo + link no 1º comentário).
 */
export async function postToFacebook(): Promise<FacebookPostResult> {
  const PAGE_ID = process.env.FB_PAGE_ID
  const ACCESS_TOKEN = process.env.FB_ACCESS_TOKEN

  if (!PAGE_ID || !ACCESS_TOKEN) {
    console.log('⚠️ Facebook Bot: Faltam as credenciais (FB_PAGE_ID ou FB_ACCESS_TOKEN). A abortar.')
    return { ok: false, reason: 'Credenciais em falta (FB_PAGE_ID ou FB_ACCESS_TOKEN).' }
  }

  console.log('📱 Facebook Bot: A procurar a melhor oferta...')

  try {
    const baseConditions = [
      eq(offers.status, 'active'),
      qualifiedOfferCondition(),
      gt(offers.dealScore, '50.00'),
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
          couponCode: offers.couponCode,
          imageUrl: offers.imageUrl,
          affiliateUrl: offers.affiliateUrl,
          storeName: stores.name,
        })
        .from(offers)
        .leftJoin(stores, eq(offers.storeId, stores.id))
        .where(and(...conds))
        .orderBy(
          sql`CASE WHEN ${offers.campaign} ILIKE '%natal%' THEN 0 ELSE 1 END`,
          desc(offers.dealScore)
        )
        .limit(20)

    let results = await fetchCandidates(queryConditions)
    if (results.length === 0 && recentlyPostedIds.size > 0) {
      recentlyPostedIds.clear()
      results = await fetchCandidates(baseConditions)
    }

    if (results.length === 0) {
      console.log('⚠️ Facebook Bot: Nenhuma oferta encontrada para publicar.')
      return { ok: false, reason: 'Nenhuma oferta elegível encontrada.' }
    }

    const topPool = results.slice(0, Math.min(10, results.length))
    const offer = topPool[Math.floor(Math.random() * topPool.length)]
    recentlyPostedIds.add(offer.id)

    const displayTitle = offer.titlePt || offer.title
    const isAmazon = Boolean(offer.storeName?.toLowerCase().includes('amazon') || offer.affiliateUrl?.includes('amazon'))
    const discountRound = Math.round(Number(offer.discountPct || 0))
    const currentNum = Number(offer.priceCurrent || 0)
    const originalNum = Number(offer.priceOriginal || 0)

    // 1. Gerar legenda com IA (com modelos válidos + fallback determinístico PT-PT)
    let caption = ''
    const apiKey = process.env.GEMINI_API_KEY
    if (apiKey) {
      const ai = new GoogleGenAI({ apiKey })
      const priceNote = isAmazon
        ? 'Nota importante: Como é da Amazon, não craves um valor fixo garantido; refere que o preço especial foi verificado hoje e pode variar na loja.'
        : `Preço Original: €${originalNum.toFixed(2)} | Preço Atual: €${currentNum.toFixed(2)} (-${discountRound}%)`

      const prompt = `Escreve um post curto e altamente viral em Português de Portugal para o Facebook (época de Prendas de Natal 2026) sobre esta oferta.
Usa emojis com moderação e cria urgência real.
O post NÃO pode conter qualquer URL/link no corpo do texto (porque o Facebook reduz o alcance).
Deve terminar exatamente com: "🔗 Link da oferta (com histórico de preço) no 1º comentário abaixo! 👇"
Informação da oferta:
Título: ${displayTitle}
${priceNote}
Cupão: ${offer.couponCode || 'Nenhum'}
Loja: ${offer.storeName || 'Loja Parceira'}
Escreve apenas o texto final do post, sem aspas nem explicações.`

      for (const model of ['gemini-2.5-flash', 'gemini-2.0-flash']) {
        try {
          const aiResponse = await ai.models.generateContent({ model, contents: prompt })
          if (aiResponse?.text?.trim()) {
            caption = aiResponse.text.trim()
            break
          }
        } catch (aiErr: any) {
          console.warn(`⚠️ Facebook Bot: falha no modelo ${model}:`, aiErr?.message || aiErr)
        }
      }
    }

    if (!caption) {
      const priceLine = isAmazon
        ? `💰 Preço especial verificado hoje na Amazon (sujeito a alteração na loja)!`
        : originalNum > currentNum && discountRound > 0
          ? `📉 De €${originalNum.toFixed(2)} por apenas €${currentNum.toFixed(2)} (-${discountRound}%)`
          : `💰 Por apenas €${currentNum.toFixed(2)}`
      const couponLine = offer.couponCode ? `\n🎟️ Cupão no carrinho: ${offer.couponCode}` : ''
      caption = `🎁 ACHADO DE NATAL 2026 // ${offer.storeName || 'RadarOfertas'}\n\n🔥 ${displayTitle}\n${priceLine}${couponLine}\n\n🔗 Link da oferta (com histórico de preço) no 1º comentário abaixo! 👇`
    }

    // 2. Selecionar imagem direta válida com fallback para OpenGraph
    const ogFallback = `https://radarofertas-psi.vercel.app/oferta/${offer.slug}/opengraph-image`
    const primaryImageUrl = isLikelyImageUrl(offer.imageUrl) ? offer.imageUrl! : ogFallback

    const publishPhoto = async (imgUrl: string) => {
      const res = await fetch(`https://graph.facebook.com/v19.0/${PAGE_ID}/photos`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: imgUrl,
          caption,
          access_token: ACCESS_TOKEN,
        }),
      })
      const data = await res.json()
      return { ok: res.ok, data }
    }

    console.log('📱 Facebook Bot: A publicar a foto...')
    let photoAttempt = await publishPhoto(primaryImageUrl)
    if (!photoAttempt.ok && primaryImageUrl !== ogFallback) {
      console.warn('⚠️ Facebook Bot: imagem principal falhou, a tentar OpenGraph fallback...', photoAttempt.data)
      photoAttempt = await publishPhoto(ogFallback)
    }

    if (!photoAttempt.ok) {
      console.error('❌ Erro a publicar no Facebook:', photoAttempt.data)
      return { ok: false, offerId: offer.id, title: displayTitle, reason: 'Erro ao publicar foto na Graph API.' }
    }

    const postId = photoAttempt.data.id as string
    console.log(`✅ Foto publicada com sucesso! Post ID: ${postId}`)

    // 3. Inserir o link no 1º Comentário
    const siteUrl = `https://radarofertas-psi.vercel.app/oferta/${offer.slug}`
    const couponSuffix = offer.couponCode ? `\n🎟️ Usa o código: ${offer.couponCode}` : ''
    const commentText = `👇 Garante já antes que esgote ou o preço suba:${couponSuffix}\n👉 ${siteUrl}\n\n🎁 Mais Prendas de Natal: https://radarofertas-psi.vercel.app/natal`

    const commentRes = await fetch(`https://graph.facebook.com/v19.0/${postId}/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: commentText,
        access_token: ACCESS_TOKEN,
      }),
    })

    if (!commentRes.ok) {
      console.error('❌ Erro a adicionar comentário:', await commentRes.json())
    } else {
      console.log('✅ Link inserido com sucesso no 1º comentário!')
    }

    return { ok: true, postId, offerId: offer.id, title: displayTitle }
  } catch (err: any) {
    console.error('❌ Erro no Facebook Bot:', err)
    return { ok: false, reason: err?.message || 'Erro interno no Facebook Bot.' }
  }
}
