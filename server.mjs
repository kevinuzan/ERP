// server.mjs
import express from 'express';
import { MongoClient, ObjectId } from 'mongodb'; // Adicionado ObjectId
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';
import bodyParser from 'body-parser';
import Anthropic from '@anthropic-ai/sdk'; // yarn add @anthropic-ai/sdk

// --- CONFIGURAÇÕES BÁSICAS ---
const app = express();
const PORT = process.env.PORT || 3000;
const DB_NAME = "planejamento_financeiro";
const COLLECTION_NAME = "transactions";
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
let individualCollection;
let disneyCollection;
let consorcioCollection;
let chatCollection;
let appSettingsCollection;

// --- CLAUDE API (chat da aba Individual) ---
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const CLAUDE_MODEL = 'claude-haiku-4-5-20251001';
const CATEGORIAS_VALIDAS = ['Lazer', 'Alimentação', 'Mercado', 'Transporte', 'Carro', 'Saúde', 'Beleza', 'Compras online', 'Compras', 'Assinaturas', 'Educação', 'Trabalho', 'Outros'];

// Regras fixas por estabelecimento (confirmadas pela usuária ou óbvias). Têm prioridade sobre a IA e sobre
// a categoria herdada de compras antigas. Ordem importa: vale a primeira que casar.
// O texto é comparado já sem acento e em minúsculas.
const REGRAS_CATEGORIA = [
    [/mercado\s*livre|amazon|shopee|aliexpress|shein|magalu|magazine luiza/, 'Compras online'],
    [/\bsonda\b|carrefour|sam'?s club|supermercado|atacad[aã]o|assai|pao de acucar|extra hiper/, 'Mercado'],
    [/^antonio\b|^juliana\b|oxxo|zafajuli|^ifd\b|ifood|minuto pa[og]|99\s?food|keeta|rappi/, 'Alimentação'],
    [/central plaza/, 'Lazer'],
    [/\bmege\b/, 'Educação'],
    [/hbom|\bhbo\b|paramount|netflix|spotify|youtube|adobe|total\s?pass|google claude|disney|prime video/, 'Assinaturas'],
    [/boticario/, 'Beleza'],
    [/pare bem/, 'Transporte'],
    [/^cea\b/, 'Compras'],
];
function categoriaPorRegra(texto) {
    const t = normalizarCategoria(texto).replace(/\s+/g, ' ');
    if (!t) return null;
    for (const [regex, categoria] of REGRAS_CATEGORIA) {
        if (regex.test(t)) return categoria;
    }
    return null;
}

// Normaliza um nome de categoria pra comparação (minúsculo, sem acento, sem espaços nas pontas)
// evitando duplicatas tipo "Bebida" / "bebida" / "Bebidas ".
function normalizarCategoria(nome) {
    return (nome || '')
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .trim()
        .toLowerCase();
}

// Dado um nome de categoria sugerido (pode ser novo) e a lista de categorias já existentes,
// retorna o nome já existente se houver um equivalente (case/acento-insensitive), ou o nome
// novo formatado em Title Case caso contrário. Nunca retorna string vazia.
function resolverCategoria(nomeSugerido, categoriasExistentes) {
    const sugerido = (nomeSugerido || '').trim();
    if (!sugerido) return 'Outros';
    const normalizado = normalizarCategoria(sugerido);
    const existente = categoriasExistentes.find(c => normalizarCategoria(c) === normalizado);
    if (existente) return existente;
    // Formata a categoria nova em Title Case (primeira letra de cada palavra maiúscula)
    return sugerido
        .toLowerCase()
        .split(/\s+/)
        .map(p => p.charAt(0).toUpperCase() + p.slice(1))
        .join(' ');
}

// Busca as categorias que já existem nos lançamentos, combinando com as categorias "base".
// Usado tanto pro prompt do chat quanto pro endpoint que alimenta os <select> do front-end.
async function listarCategorias() {
    let categoriasDb = [];
    try {
        if (individualCollection) {
            categoriasDb = await individualCollection.distinct('category');
        }
    } catch (e) {
        console.error('Erro ao buscar categorias existentes:', e);
    }
    const todas = [...CATEGORIAS_VALIDAS];
    for (const c of categoriasDb) {
        if (c && !todas.some(t => normalizarCategoria(t) === normalizarCategoria(c))) {
            todas.push(c);
        }
    }
    return todas;
}
const OWNERS_VALIDOS = ['Kevin', 'Any', 'Conjunto'];

// --- FECHAMENTO DA FATURA (cartão fecha dia 25) ---
const CARD_CLOSING_DAY = 25;

// "Hoje" no fuso de São Paulo (UTC-3, sem horário de verão atualmente).
// Usamos os getters UTC sobre essa data já deslocada pra ler "dia/mês/ano locais" de forma simples.
function hojeEmSaoPaulo() {
    const agora = new Date();
    return new Date(agora.getTime() - 3 * 60 * 60 * 1000);
}

function cicloAtualKey(dataSp) {
    return `${dataSp.getUTCFullYear()}-${String(dataSp.getUTCMonth() + 1).padStart(2, '0')}`;
}

async function getEstadoFatura() {
    let estado = await appSettingsCollection.findOne({ _id: 'billing_cycle' });
    if (!estado) {
        estado = { _id: 'billing_cycle', overrideAtivo: false, overrideAno: null, overrideMes: null, ativadoNoCiclo: null };
        await appSettingsCollection.insertOne(estado);
    }

    // Se o calendário real já alcançou o mês de destino do override, ele deixa de ser necessário
    // (novos lançamentos já caem nesse mês naturalmente) — desativa sozinho.
    const hoje = hojeEmSaoPaulo();
    if (estado.overrideAtivo && estado.overrideAno === hoje.getUTCFullYear() && estado.overrideMes === hoje.getUTCMonth() + 1) {
        await appSettingsCollection.updateOne({ _id: 'billing_cycle' }, { $set: { overrideAtivo: false } });
        estado.overrideAtivo = false;
    }

    return estado;
}

// Decide a qual mês/ano um gasto deve ser contado (mesReferencia/anoReferencia),
// que pode ser diferente do mês/ano real da data da compra durante a janela de
// fechamento da fatura (dia 25 em diante), se o modo "próximo mês" estiver ativo.
// Só se aplica a lançamentos datados de HOJE (não mexe em parcelas futuras já datadas).
async function calcularReferencia(dataCompra) {
    const estado = await getEstadoFatura();
    const hoje = hojeEmSaoPaulo();
    const dataNoMesAtual = dataCompra.getUTCFullYear() === hoje.getUTCFullYear()
        && dataCompra.getUTCMonth() === hoje.getUTCMonth();

    if (estado.overrideAtivo && dataNoMesAtual) {
        return { anoReferencia: estado.overrideAno, mesReferencia: estado.overrideMes };
    }
    return { anoReferencia: dataCompra.getUTCFullYear(), mesReferencia: dataCompra.getUTCMonth() + 1 };
}

// Soma "meses" a uma referência ano/mês (mesBase 1-indexado), normalizando virada de ano.
function avancarReferencia(anoBase, mesBase, meses) {
    const totalMeses = (mesBase - 1) + meses;
    const anoReferencia = anoBase + Math.floor(totalMeses / 12);
    const mesReferencia = (totalMeses % 12) + 1;
    return { anoReferencia, mesReferencia };
}

// Decide a data (campo "date") de um lançamento a partir da referência já calculada. Se a
// referência é o mesmo mês/ano real de hoje, mantém a data/hora exata do lançamento. Se a
// referência aponta pra outro mês (ex: "vale pro mês seguinte" durante o fechamento da fatura),
// grava como dia 1 desse mês de referência — pra não aparecer com data de hoje num mês que não é o de hoje.
function dataParaReferencia(referencia, dataReal) {
    const hoje = hojeEmSaoPaulo();
    const referenciaEhMesRealAtual = referencia.anoReferencia === hoje.getUTCFullYear()
        && referencia.mesReferencia === hoje.getUTCMonth() + 1;
    if (referenciaEhMesRealAtual) {
        return dataReal;
    }
    return new Date(Date.UTC(referencia.anoReferencia, referencia.mesReferencia - 1, 1));
}
// Substitua esta string pela sua URI de conexão do MongoDB
// IMPORTANTE: prioriza MONGO_URL (rede PRIVADA do Railway, entre serviços do mesmo projeto —
// não conta como Network Egress) e só cai pra MONGO_PUBLIC_URL (rede pública, conta egress) se a
// privada não estiver disponível (ex: rodando local ou Mongo em outro provedor).
const MONGO_URI = process.env.MONGO_URL || process.env.MONGO_PUBLIC_URL || "SUA_URI_LOCAL_DE_TESTE";

// --- MIDDLEWARES ---
app.use(cors());
app.use(express.json());
app.use(bodyParser.json());

// Servir arquivos estáticos (assumindo que o index.html está na raiz)
// Cache de 1 dia pros arquivos estáticos — reduz egress evitando reenviar o mesmo arquivo (ícones,
// css) toda vez que alguém abre o app. O service-worker.js fica de fora (precisa ser sempre
// buscado fresco, senão o navegador nunca percebe que existe uma versão nova do cache).
app.use(express.static(path.join(__dirname, 'public'), {
    maxAge: '1d',
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('service-worker.js')) {
            res.setHeader('Cache-Control', 'no-cache');
        }
    }
}));
app.get('/', function (req, res) {
    res.sendFile(path.join(__dirname, 'index.html'));
});


import cron from 'node-cron';
import webpush from 'web-push';

// 1. Configure as chaves que você gerou no passo anterior
const publicVapidKey = process.env.VAPID_PUBLIC_KEY;
console.log(publicVapidKey)
const privateVapidKey = process.env.VAPID_PRIVATE_KEY;
webpush.setVapidDetails('mailto:uzankevin93@gmail.com', publicVapidKey, privateVapidKey);

// 2. Array para guardar as inscrições (em produção, salve isso em uma collection no MongoDB)
let pushSubscriptions = [];

app.post('/api/subscribe', async (req, res) => {
    const subscription = req.body;
    try {
        const subsCollection = sharedDb.collection('subscriptions');

        // Evita duplicados (usa o endpoint como ID único)
        await subsCollection.updateOne(
            { endpoint: subscription.endpoint },
            { $set: subscription },
            { upsert: true }
        );

        res.status(201).json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

async function verificarVencimentos() {
    try {
        const transactionsColl = sharedDb.collection('transactions');
        const subsCollection = sharedDb.collection('subscriptions');

        // Pega a data de HOJE (zerando horas para comparar apenas o dia)
        const hoje = new Date();
        hoje.setHours(0, 0, 0, 0);

        // Só interessa aqui o que vence entre ontem e daqui a 3 dias (o aviso é só pros próximos
        // 0-2 dias, com uma folga). Buscar TODAS as despesas já lançadas desde sempre (como era
        // antes) carrega o histórico inteiro na memória todo santo dia, e esse histórico só cresce
        // com o tempo — era um dos maiores motivos do uso de memória subir aos poucos.
        const janelaInicio = new Date(hoje.getTime() - 1 * 24 * 60 * 60 * 1000);
        const janelaFim = new Date(hoje.getTime() + 3 * 24 * 60 * 60 * 1000);
        const despesas = await transactionsColl.find({
            type: 'DESPESA',
            date: { $gte: janelaInicio, $lt: janelaFim }
        }).toArray();
        const assinaturas = await subsCollection.find().toArray();

        if (assinaturas.length === 0) return;

        for (const despesa of despesas) {
            const dataVenc = new Date(despesa.date);
            dataVenc.setHours(0, 0, 0, 0);

            // Calcula a diferença em milissegundos e converte para dias
            const diffTime = dataVenc.getTime() - hoje.getTime();
            const diffDays = Math.round(diffTime / (1000 * 60 * 60 * 24));

            let mensagem = "";
            if (diffDays === 2) mensagem = `⏰ Conta chegando! "${despesa.description}" R$ ${despesa.value} vence em 2 dias.`;
            else if (diffDays === 1) mensagem = `⚠️ Atenção: "${despesa.description}" R$ ${despesa.value} vence amanhã!`;
            else if (diffDays === 0) mensagem = `💸 Vence HOJE: "${despesa.description}" R$ ${despesa.value}.`;

            console.log(mensagem)
            if (mensagem) {
                const payload = JSON.stringify({
                    title: "Alerta de Vencimento",
                    body: mensagem,
                    url: "/"
                });
                // console.log(mensagem)
                // Dispara para todos os dispositivos
                // assinaturas.forEach(sub => {
                //     webpush.sendNotification(sub, payload).catch(err => {
                //         if (err.statusCode === 410) {
                //             subsCollection.deleteOne({ endpoint: sub.endpoint });
                //         }
                //     });
                // });
                const envios = assinaturas.map(sub =>
                    webpush.sendNotification(sub, payload).catch(err => {
                        // Se a notificação falhar porque o token expirou (erro 410), removemos do banco
                        if (err.statusCode === 410) {
                            subsCollection.deleteOne({ endpoint: sub.endpoint });
                        }
                    })
                );
                await Promise.all(envios);
            }
        }
        // console.log("✅ Varredura de 17:15 finalizada.");
    } catch (error) {
        console.error("❌ Erro no processamento do cron:", error);
    }
}

// 4. Agenda para rodar todo dia às 08:00 da manhã
cron.schedule('30 11 * * *', () => {
    console.log("Executando verificação de vencimentos...");
    verificarVencimentos();
});

// 4. Rota para você disparar a mensagem (O GATILHO)
app.get('/api/send-notif', async (req, res) => {
    const payload = JSON.stringify({ title: "Finanças App", body: "Você recebeu uma atualização!" });
    try {
        // Manda para todo mundo que acessou o site e aceitou o push
        const assinaturas = await sharedDb.collection('subscriptions').find().toArray();
        await Promise.all(assinaturas.map(sub => webpush.sendNotification(sub, payload)));
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.stack });
    }
});
app.get('/api/test-push', async (req, res) => {
    try {
        const subsCollection = sharedDb.collection('subscriptions');

        // 1. Pega todas as assinaturas guardadas no banco
        const allSubs = await subsCollection.find().toArray();

        console.log(`Disparando para ${allSubs.length} dispositivos cadastrados.`);
        await verificarVencimentos();
        // const payload = JSON.stringify({
        //     title: "Teste de Notificação",
        //     body: "Se você recebeu isso, o banco de dados está funcionando!",
        //     url: "/"
        // });

        // // 2. Envia para cada uma delas
        // const envios = allSubs.map(sub =>
        //     webpush.sendNotification(sub, payload).catch(err => {
        //         // Se a notificação falhar porque o token expirou (erro 410), removemos do banco
        //         if (err.statusCode === 410) {
        //             subsCollection.deleteOne({ endpoint: sub.endpoint });
        //         }
        //     })
        // );

        // await Promise.all(envios);
        res.json({ success: `Disparado para ${allSubs.length} dispositivos!` });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// --- CONEXÃO PERSISTENTE COM O MONGODB ---
// Uma única conexão (com seu próprio pool interno) reutilizada por TODA a aplicação. Abrir um
// "new MongoClient(...)" novo a cada requisição (como algumas rotas antigas faziam, e nunca
// fechavam) deixa conexões penduradas pra sempre, cada uma mandando heartbeats periódicos —
// isso, somado a usar a URL pública em vez da rede privada do Railway, é a explicação mais provável
// pro alto consumo de Network Egress.
let transactionsCollection;
let sharedDb;

async function connectDB() {
    try {
        const client = new MongoClient(MONGO_URI);
        console.log(`URI de Conexão: ${MONGO_URI.substring(0, 30)}...`); // Log da URI truncada
        await client.connect();
        const db = client.db(DB_NAME);
        sharedDb = db;
        transactionsCollection = db.collection(COLLECTION_NAME);
        individualCollection = db.collection("individual_expenses"); // Nova coleção
        disneyCollection = db.collection("disney_expenses");
        // Dentro da função de conexão ao banco:
        consorcioCollection = db.collection("consorcio_config");
        chatCollection = db.collection("chat_messages");
        appSettingsCollection = db.collection("app_settings");
        console.log(`Conectado ao MongoDB: DB '${DB_NAME}'`);

        app.listen(PORT, () => {
            console.log(`Servidor API rodando em http://localhost:${PORT}`);
        });
    } catch (error) {
        console.error("ERRO FATAL: Falha ao conectar ao Banco de Dados.", error);
        process.exit(1);
    }
}

// 💡 NOVO: Mecanismo de sincronização para garantir que a replicação não seja executada simultaneamente
let isReplicating = false;
let replicationPromise = Promise.resolve(0);

/**
 * Cria transações recorrentes no DB para o mês/ano solicitado, 
 * baseando-se nas transações recorrentes do mês anterior.
 */
async function replicateRecurringTransactions(year, month) {
    if (!transactionsCollection) return 0;

    // Se já estiver replicando, espere a promessa atual ser resolvida
    if (isReplicating) {
        return replicationPromise;
    }

    // Marca como em andamento e armazena a promessa de execução
    isReplicating = true;
    replicationPromise = (async () => {
        try {
            // 🌟 CORREÇÃO DE DATA: Define o mês atual em UTC
            const targetStartDate = new Date(Date.UTC(year, month - 1, 1));
            const targetEndDate = new Date(Date.UTC(year, month, 1));

            // 1. BUSCA: Transações recorrentes ORIGINAIS (ROOT) inseridas em qualquer mês anterior.
            // 💡 NOVO FILTRO: isSuperseded: { $ne: true } -> Garante que o modelo não foi substituído
            const recurringModels = await transactionsCollection.find({
                date: { $lt: targetStartDate }, // Transações anteriores ao mês alvo
                isRecurrent: true,
                replicatedFromId: { $exists: false }, // APENAS modelos originais (ROOT)
                isSuperseded: { $ne: true } // Ignora modelos que foram desativados
            }).toArray();

            if (recurringModels.length === 0) {
                return 0;
            }

            // 💡 CHECAGEM DE EXISTÊNCIA: Pré-busca de todas as réplicas existentes no mês alvo.
            // Conta TAMBÉM as réplicas que o usuário editou para "não recorrente" (elas mantêm o vínculo com
            // o modelo): o mês já está ocupado por elas, então não deve ser gerada uma cópia nova do modelo.
            const existingReplicas = await transactionsCollection.find({
                date: { $gte: targetStartDate, $lt: targetEndDate },
                replicatedFromId: { $exists: true }
            }).project({ replicatedFromId: 1 }).toArray();

            const existingRootIds = new Set(existingReplicas.map(r => r.replicatedFromId.toString()));

            // 2. REPLICA: Cria novas transações para o mês alvo
            const transactionsToInsert = [];

            for (const model of recurringModels) {

                // CHECAGEM RÁPIDA: Se o ID do modelo ROOT já está na lista de réplicas, pule.
                if (existingRootIds.has(model._id.toString())) {
                    continue;
                }

                // Recorrência encerrada: o usuário excluiu a cobrança nesse mês, então a série acaba ali
                // (sem isso, a cobrança excluída era gerada de novo na próxima vez que o mês era aberto).
                if (model.recorrenciaEncerradaEm && targetStartDate >= model.recorrenciaEncerradaEm) {
                    continue;
                }
                // Mês avulso excluído: o usuário apagou a versão editada ("não recorrente") deste mês e a série
                // continua nos outros meses, então só este mês é pulado.
                if ((model.mesesIgnorados || []).some(d => new Date(d).getTime() === targetStartDate.getTime())) {
                    continue;
                }

                // --- 3. Geração da nova data ---

                // 1. Obter o dia do mês original de forma segura em UTC
                const dayOfMonth = model.date.getUTCDate();

                // 2. Calcular o número de dias no mês ALVO
                const daysInTargetMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();

                // 3. Escolher o dia mais seguro: o dia original OU o último dia do mês alvo (Math.min)
                const safeDay = Math.min(dayOfMonth, daysInTargetMonth);

                // 4. Criar a data final em UTC.
                const finalDate = new Date(Date.UTC(
                    year,
                    month - 1, // Mês alvo (0-indexado)
                    safeDay,   // Dia seguro (1-31)
                    model.date.getUTCHours(),
                    model.date.getUTCMinutes()
                ));

                // --- 4. Montagem da Transação ---

                // Clona o objeto, copiando apenas os campos necessários e definindo replicatedFromId
                const newTransaction = {
                    description: model.description,
                    value: model.value,
                    type: model.type,
                    category: model.category,
                    isRecurrent: model.isRecurrent,
                    // -------------------------------------------------------------
                    date: finalDate, // Data corrigida
                    replicatedFromId: model._id, // Aponta para o modelo ROOT
                };

                transactionsToInsert.push(newTransaction);
            }

            if (transactionsToInsert.length > 0) {
                await transactionsCollection.insertMany(transactionsToInsert);
            }

            return transactionsToInsert.length;
        } catch (error) {
            console.error("Erro na replicação de transações:", error);
            return 0;
        } finally {
            // Desmarca a flag de sincronização (IMPORTANTE)
            isReplicating = false;
        }
    })();

    // Retorna a promessa para que ambas as rotas aguardem a conclusão
    return replicationPromise;
}

// Nome da despesa na aba Geral que representa a fatura do cartão (comparação sem diferenciar
// maiúsculas/minúsculas nem espaços nas pontas).
const DESCRICAO_FATURA_UNIQUE = 'fatura unique';

/**
 * Soma "valor" na despesa "Fatura Unique" (aba Geral) do mês de referência informado. Pedido do
 * usuário: todo gasto lançado pelo chat (aba Individual) deve contar automaticamente na fatura do
 * cartão que já existe na aba Geral, em vez de ficar só lançado na Individual, desconectado da
 * fatura. Garante que as recorrências desse mês já foram replicadas antes de procurar (senão, num
 * mês ainda não "visitado" na tela Geral, a Fatura Unique daquele mês nem existiria ainda).
 * Retorna true se achou e somou, false se não achou nenhuma "Fatura Unique" nesse mês.
 */
async function somarFaturaUnique(anoReferencia, mesReferencia, valor) {
    if (!transactionsCollection) return false;
    await replicateRecurringTransactions(anoReferencia, mesReferencia);

    const start = new Date(Date.UTC(anoReferencia, mesReferencia - 1, 1));
    const end = new Date(Date.UTC(anoReferencia, mesReferencia, 1));
    const fatura = await transactionsCollection.findOne({
        type: 'DESPESA',
        date: { $gte: start, $lt: end },
        description: { $regex: new RegExp(`^\\s*${DESCRICAO_FATURA_UNIQUE}\\s*$`, 'i') },
    });
    if (!fatura) return false;

    await transactionsCollection.updateOne({ _id: fatura._id }, { $inc: { value: valor } });
    return true;
}

// Inicia o servidor e a conexão
connectDB();


// --- ROTA 1: Resumo Mensal (GET /api/summary) ---
// ... (código resumido, não alterado) ...
app.get('/api/summary', async (req, res) => {
    if (!transactionsCollection) {
        return res.status(503).json({ error: "Servidor indisponível: Conexão DB falhou." });
    }

    const { year, month } = req.query;
    if (!year || !month) {
        return res.status(400).json({ error: "Parâmetros 'year' e 'month' (numéricos) são obrigatórios." });
    }

    const y = parseInt(year);
    const m = parseInt(month);

    // 1. Checa e cria transações recorrentes antes de agregar (agora sincronizado)
    const insertedCount = await replicateRecurringTransactions(y, m);
    if (insertedCount > 0) {
        console.log(`[Recorrência] Inseridas ${insertedCount} transações para ${m}/${y}`);
    }

    // 2. Define o intervalo de datas em UTC para a busca (do 1º dia do mês até o 1º dia do próximo mês)
    const startDate = new Date(Date.UTC(y, m - 1, 1));
    const endDate = new Date(Date.UTC(y, m, 1));

    try {
        // --- AGGREGATION PIPELINE ---
        const summary = await transactionsCollection.aggregate([
            { $match: { date: { $gte: startDate, $lt: endDate } } },
            { $group: { _id: { type: "$type", category: "$category" }, totalValue: { $sum: "$value" } } },
            {
                $group: {
                    _id: "$_id.type",
                    total: { $sum: "$totalValue" },
                    breakdown: { $push: { category: "$_id.category", total: "$totalValue" } },
                }
            },
            { $project: { _id: 0, type: "$_id", total: 1, breakdown: 1 } }
        ]).toArray();

        // Calcula o Saldo
        const receitas = summary.find(s => s.type === 'RECEITA')?.total || 0;
        const despesas = summary.find(s => s.type === 'DESPESA')?.total || 0;
        const saldo = receitas - despesas;


        res.json({
            month: m,
            year: y,
            data: summary,
            saldo: saldo,
        });

    } catch (error) {
        console.error("Erro na Aggregation Pipeline:", error);
        res.status(500).json({ error: "Erro interno do servidor ao gerar o resumo." });
    }
});
// --- ORÇAMENTO DO MÊS ---
// "Disponível" = Sobra/Déficit da aba Geral (que já vai diminuindo conforme a "Fatura Unique" recebe os
// gastos). Como só os gastos lançados pelo chat e pelas notificações do Santander somam na Fatura Unique,
// só eles entram em "já gastou": assim, orçamento inicial = sobra atual + o que já foi gasto, e a
// porcentagem fica coerente. Usado pelo card da aba Individual e pelos avisos push.
async function calcularOrcamentoMes(y, m) {
    await replicateRecurringTransactions(y, m);
    const start = new Date(Date.UTC(y, m - 1, 1));
    const end = new Date(Date.UTC(y, m, 1));

    // Sobra / Déficit do mês (mesma conta do /api/summary)
    const totais = await transactionsCollection.aggregate([
        { $match: { date: { $gte: start, $lt: end } } },
        { $group: { _id: "$type", total: { $sum: "$value" } } },
    ]).toArray();
    const receitas = totais.find(t => t._id === 'RECEITA')?.total || 0;
    const despesas = totais.find(t => t._id === 'DESPESA')?.total || 0;
    const saldo = receitas - despesas;

    // Gastos do mês de referência que somam na Fatura Unique (chat + Santander)
    const filtroMes = {
        $and: [
            {
                $or: [
                    { somouNaFatura: true },
                    { somouNaFatura: { $exists: false }, origem: { $in: ['chat-claude', SANTANDER_ORIGEM] } },
                ],
            },
            {
                $or: [
                    { anoReferencia: y, mesReferencia: m },
                    { anoReferencia: { $exists: false }, date: { $gte: start, $lt: end } },
                ],
            },
        ],
    };
    const agg = await individualCollection.aggregate([
        { $match: filtroMes },
        { $group: { _id: null, total: { $sum: "$value" } } },
    ]).toArray();
    const gasto = agg[0]?.total || 0;

    // Ciclo do orçamento = ciclo da fatura: o mês de referência M vai do dia 26 do mês anterior até o dia 25
    // de M, e RENOVA todo dia 26 (o mesmo fechamento do cartão, CARD_CLOSING_DAY).
    // Dias restantes contam hoje até o dia 25 (inclusive). Antes do ciclo começar, vale o ciclo inteiro;
    // depois que ele encerrou (dia 26 em diante), não há mais dias a contar.
    const DIA_MS = 24 * 60 * 60 * 1000;
    const diaRenovacao = CARD_CLOSING_DAY + 1;
    const inicioCiclo = Date.UTC(y, m - 2, diaRenovacao);     // dia 26 do mês anterior
    const renovaEm = Date.UTC(y, m - 1, diaRenovacao);        // dia 26 do mês de referência
    const hoje = hojeEmSaoPaulo();
    const hojeDia = Date.UTC(hoje.getUTCFullYear(), hoje.getUTCMonth(), hoje.getUTCDate());
    let diasRestantes = null;
    let emCurso = false;
    let gastoHoje = 0;
    if (hojeDia < inicioCiclo) {
        diasRestantes = Math.round((renovaEm - inicioCiclo) / DIA_MS);
    } else if (hojeDia < renovaEm) {
        emCurso = true;
        diasRestantes = Math.round((renovaEm - hojeDia) / DIA_MS);
        const inicioHoje = new Date(hojeDia + 3 * 60 * 60 * 1000); // 00:00 em Brasília
        const fimHoje = new Date(inicioHoje.getTime() + DIA_MS);
        const aggHoje = await individualCollection.aggregate([
            { $match: { ...filtroMes, dataCompra: { $gte: inicioHoje, $lt: fimHoje } } },
            { $group: { _id: null, total: { $sum: "$value" } } },
        ]).toArray();
        gastoHoje = aggHoje[0]?.total || 0;
    }
    const iso = ms => new Date(ms).toISOString().slice(0, 10);

    const orcamento = saldo + gasto; // quanto estava disponível antes desses gastos
    const r2 = n => Math.round(n * 100) / 100;
    return {
        year: y,
        month: m,
        saldo: r2(saldo),
        gasto: r2(gasto),
        gastoHoje: r2(gastoHoje),
        orcamento: r2(orcamento),
        percentual: orcamento > 0 ? Math.round((gasto / orcamento) * 1000) / 10 : null,
        diasRestantes,
        gastoDiarioSugerido: diasRestantes && saldo > 0 ? r2(saldo / diasRestantes) : null,
        cicloInicio: iso(inicioCiclo),               // primeiro dia do ciclo (dia 26)
        cicloFim: iso(renovaEm - DIA_MS),            // último dia do ciclo (dia 25)
        cicloEmCurso: emCurso,
        cicloEncerrado: hojeDia >= renovaEm,
    };
}

app.get('/api/budget-status', async (req, res) => {
    if (!transactionsCollection || !individualCollection) {
        return res.status(503).json({ error: "Servidor indisponível: Conexão DB falhou." });
    }
    const y = parseInt(req.query.year);
    const m = parseInt(req.query.month);
    if (!Number.isInteger(y) || !Number.isInteger(m) || m < 1 || m > 12) {
        return res.status(400).json({ error: "Parâmetros 'year' e 'month' (numéricos) são obrigatórios." });
    }
    try {
        let orcamento = await calcularOrcamentoMes(y, m);
        // auto=1 (card da aba Individual): no dia 26 o ciclo renova. Se o ciclo do mês pedido acabou de
        // encerrar, mostra o ciclo seguinte, que é o que está valendo hoje.
        if (req.query.auto === '1' && orcamento.cicloEncerrado) {
            const prox = avancarReferencia(y, m, 1);
            const seguinte = await calcularOrcamentoMes(prox.anoReferencia, prox.mesReferencia);
            if (seguinte.cicloEmCurso) orcamento = { ...seguinte, cicloAvancado: true };
        }
        res.json(orcamento);
    } catch (error) {
        console.error("Erro ao calcular orçamento do mês:", error);
        res.status(500).json({ error: "Erro ao calcular orçamento do mês." });
    }
});

// --- ESTATÍSTICAS (aba 📊) ---
// Série mês a mês dos últimos N meses (padrão 12), terminando no mês de referência atual:
//  - Geral: receitas, despesas e saldo do mês; valor da despesa "Fatura Unique" (a conta do cartão).
//  - Individual: total gasto e quebra por categoria e por dono (pelo mês de REFERÊNCIA da fatura).
// Meses ainda sem recorrências geradas são gerados aqui (igual a abrir o mês na aba Geral).
function mesesAnteriores(anoFim, mesFim, quantidade) {
    const lista = [];
    for (let i = quantidade - 1; i >= 0; i--) {
        const idx = anoFim * 12 + (mesFim - 1) - i;
        lista.push({ ano: Math.floor(idx / 12), mes: (idx % 12) + 1 });
    }
    return lista;
}

app.get('/api/estatisticas', async (req, res) => {
    if (!transactionsCollection || !individualCollection) {
        return res.status(503).json({ error: "Servidor indisponível: Conexão DB falhou." });
    }
    try {
        const quantidade = Math.min(24, Math.max(3, parseInt(req.query.meses) || 12));
        const hoje = hojeEmSaoPaulo();
        const refHoje = await calcularReferencia(new Date(Date.UTC(hoje.getUTCFullYear(), hoje.getUTCMonth(), hoje.getUTCDate())));
        const anoFim = parseInt(req.query.ano) > 2000 ? parseInt(req.query.ano) : refHoje.anoReferencia;
        const mesFim = parseInt(req.query.mes) >= 1 && parseInt(req.query.mes) <= 12 ? parseInt(req.query.mes) : refHoje.mesReferencia;
        const lista = mesesAnteriores(anoFim, mesFim, quantidade);

        // Garante as recorrências dos meses até hoje (não gera meses futuros além do mês final pedido).
        for (const { ano, mes } of lista) {
            await replicateRecurringTransactions(ano, mes);
        }

        const inicio = new Date(Date.UTC(lista[0].ano, lista[0].mes - 1, 1));
        const fim = new Date(Date.UTC(anoFim, mesFim, 1));

        const geral = await transactionsCollection.aggregate([
            { $match: { date: { $gte: inicio, $lt: fim } } },
            {
                $group: {
                    _id: {
                        ano: { $year: '$date' },
                        mes: { $month: '$date' },
                        type: '$type',
                        fatura: { $regexMatch: { input: { $ifNull: ['$description', ''] }, regex: `^\\s*${DESCRICAO_FATURA_UNIQUE}\\s*$`, options: 'i' } },
                    },
                    total: { $sum: '$value' },
                },
            },
        ]).toArray();

        const filtroInd = { $or: lista.map(({ ano, mes }) => ({ anoReferencia: ano, mesReferencia: mes })) };
        const individual = await individualCollection.aggregate([
            { $match: filtroInd },
            { $group: { _id: { ano: '$anoReferencia', mes: '$mesReferencia', categoria: '$category', dono: '$owner' }, total: { $sum: '$value' } } },
        ]).toArray();

        const chave = (a, m) => `${a}-${String(m).padStart(2, '0')}`;
        const meses = lista.map(({ ano, mes }) => ({
            chave: chave(ano, mes), ano, mes,
            receitas: 0, despesas: 0, saldo: 0, fatura: 0,
            individual: 0, porCategoria: {}, porDono: {},
        }));
        const porChave = Object.fromEntries(meses.map(m => [m.chave, m]));

        for (const g of geral) {
            const m = porChave[chave(g._id.ano, g._id.mes)];
            if (!m) continue;
            if (g._id.type === 'RECEITA') m.receitas += g.total;
            else if (g._id.type === 'DESPESA') {
                m.despesas += g.total;
                if (g._id.fatura) m.fatura += g.total;
            }
        }
        for (const i of individual) {
            const m = porChave[chave(i._id.ano, i._id.mes)];
            if (!m) continue;
            const cat = i._id.categoria || 'Outros';
            m.individual += i.total;
            m.porCategoria[cat] = (m.porCategoria[cat] || 0) + i.total;
            m.porDono[i._id.dono || '—'] = (m.porDono[i._id.dono || '—'] || 0) + i.total;
        }
        const r2 = (n) => Math.round(n * 100) / 100;
        for (const m of meses) {
            m.saldo = r2(m.receitas - m.despesas);
            m.receitas = r2(m.receitas); m.despesas = r2(m.despesas); m.fatura = r2(m.fatura); m.individual = r2(m.individual);
            for (const k of Object.keys(m.porCategoria)) m.porCategoria[k] = r2(m.porCategoria[k]);
            for (const k of Object.keys(m.porDono)) m.porDono[k] = r2(m.porDono[k]);
        }
        res.json({ meses, mesAtual: chave(anoFim, mesFim) });
    } catch (error) {
        console.error("Erro ao gerar estatísticas:", error);
        res.status(500).json({ error: "Erro ao gerar estatísticas." });
    }
});

// --- AVISO PUSH DO ORÇAMENTO (a cada compra do Santander registrada ou cancelada) ---
const LIMIARES_ORCAMENTO = [30, 50, 80, 100];
const fmtBRL = n => new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(n);

async function enviarPushParaTodos(title, body) {
    if (!sharedDb || !process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) return;
    const subsCollection = sharedDb.collection('subscriptions');
    const assinaturas = await subsCollection.find().toArray();
    if (assinaturas.length === 0) return;
    const payload = JSON.stringify({ title, body, url: "/" });
    await Promise.all(assinaturas.map(sub =>
        webpush.sendNotification(sub, payload).catch(err => {
            // Inscrição expirada/removida: limpa do banco
            if (err.statusCode === 404 || err.statusCode === 410) {
                subsCollection.deleteOne({ endpoint: sub.endpoint });
            } else {
                console.warn('Falha ao enviar push:', err.statusCode || err.message);
            }
        })
    ));
}

// Monta e envia o push de uma compra: o que aconteceu + quanto já gastou, quanto resta e o gasto sugerido por dia.
// Nunca lança erro (um push que falha não pode atrapalhar o registro da compra).
async function notificarOrcamentoPush({ cancelada, descricao, valor, owner, ano, mes }) {
    try {
        const o = await calcularOrcamentoMes(ano, mes);

        let titulo = cancelada
            ? `↩️ Compra cancelada: ${descricao} ${fmtBRL(valor)}`
            : `💳 ${descricao} ${fmtBRL(valor)} (${owner})`;

        // Compra que fez o gasto cruzar 30% / 50% / 80% / 100% do disponível
        if (!cancelada && o.orcamento > 0) {
            const antes = ((o.gasto - valor) / o.orcamento) * 100;
            const depois = (o.gasto / o.orcamento) * 100;
            const cruzado = LIMIARES_ORCAMENTO.filter(l => antes < l && depois >= l).pop();
            if (cruzado) titulo = `⚠️ Passou de ${cruzado}% do orçamento! ${titulo}`;
        }

        const linhas = [];
        const pctTexto = o.percentual === null ? '' : ` (${String(o.percentual).replace('.', ',')}% do disponível)`;
        linhas.push(`Já gastou ${fmtBRL(o.gasto)}${pctTexto}`);
        if (o.saldo < 0) {
            linhas.push(`Déficit de ${fmtBRL(Math.abs(o.saldo))} no mês`);
        } else if (o.diasRestantes) {
            const dias = o.diasRestantes === 1 ? '1 dia' : `${o.diasRestantes} dias`;
            const ate = o.cicloFim ? ` (até ${o.cicloFim.slice(8, 10)}/${o.cicloFim.slice(5, 7)})` : '';
            linhas.push(`Restam ${fmtBRL(o.saldo)} para ${dias}${ate}`
                + (o.gastoDiarioSugerido !== null ? ` → ${fmtBRL(o.gastoDiarioSugerido)} por dia` : ''));
        } else {
            linhas.push(`Sobraram ${fmtBRL(o.saldo)} no mês`);
        }
        if (o.diasRestantes && o.gastoHoje > 0) linhas.push(`Hoje: ${fmtBRL(o.gastoHoje)}`);

        await enviarPushParaTodos(titulo, linhas.join('\n'));
    } catch (error) {
        console.error('Erro ao enviar push do orçamento:', error);
    }
}

// --- GASTOS PARCELADOS + FATURA UNIQUE ---
// Regra: todo gasto da aba Individual que somou na "Fatura Unique" ao ser criado precisa ser subtraído
// dela quando for excluído (e ajustado quando for editado). O campo "somouNaFatura" registra se a soma
// aconteceu; gastos antigos, sem o campo, são tratados pela origem (chat e Santander sempre somaram).
function gastoSomouNaFatura(doc) {
    if (typeof doc.somouNaFatura === 'boolean') return doc.somouNaFatura;
    return ['chat-claude', SANTANDER_ORIGEM].includes(doc.origem);
}

// Mês/ano de referência do gasto (gastos muito antigos não têm o campo: usa o mês da própria data).
function referenciaDoGasto(doc) {
    const d = new Date(doc.date);
    return {
        ano: doc.anoReferencia ?? d.getUTCFullYear(),
        mes: doc.mesReferencia ?? d.getUTCMonth() + 1,
    };
}

function escapeRegex(texto) {
    return String(texto).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Descobre se o gasto é uma parcela e qual (nº/total). Parcelas novas trazem os campos
// parcelaNumero/parcelaTotal; as antigas só têm "(2/10)" no final da descrição.
function infoParcela(doc) {
    const base = String(doc.description || '').replace(/\s*\(\d+\/\d+\)\s*$/, '');
    if (doc.parcelaTotal > 1 && doc.parcelaNumero) {
        return { numero: doc.parcelaNumero, total: doc.parcelaTotal, base };
    }
    const m = String(doc.description || '').match(/^(.*?)\s*\((\d+)\/(\d+)\)\s*$/);
    if (m && parseInt(m[3]) > 1) {
        return { numero: parseInt(m[2]), total: parseInt(m[3]), base: m[1] };
    }
    return null;
}

// Parcelas seguintes à informada (nº maior), do mesmo parcelamento.
async function localizarParcelasSeguintes(doc) {
    const info = infoParcela(doc);
    if (!info) return [];

    if (doc.grupoParcelas) {
        return individualCollection.find({ grupoParcelas: doc.grupoParcelas, parcelaNumero: { $gt: info.numero } }).toArray();
    }

    // Parcelas antigas (sem grupo): mesma descrição base, mesmo dono, mesmo total de parcelas e mesmo valor.
    const regex = new RegExp(`^${escapeRegex(info.base)}\\s*\\((\\d+)/${info.total}\\)\\s*$`);
    const candidatos = await individualCollection.find({ owner: doc.owner, description: { $regex: regex } }).toArray();
    return candidatos.filter(c =>
        String(c._id) !== String(doc._id)
        && !c.grupoParcelas
        && Math.abs(c.value - doc.value) < 0.011
        && new Date(c.date) >= new Date(doc.date)
        && parseInt(c.description.match(regex)[1]) > info.numero
    );
}

// Exclui o gasto (e, se for parcela, as parcelas seguintes), descontando cada um da Fatura Unique do seu mês.
async function excluirGastoComParcelas(doc) {
    const seguintes = await localizarParcelasSeguintes(doc);
    const todos = [doc, ...seguintes];
    let descontado = 0;
    for (const g of todos) {
        await individualCollection.deleteOne({ _id: g._id });
        if (gastoSomouNaFatura(g)) {
            const ref = referenciaDoGasto(g);
            const ok = await somarFaturaUnique(ref.ano, ref.mes, -g.value);
            if (ok) descontado += g.value;
        }
    }
    return { deletados: todos.length, descontado: Math.round(descontado * 100) / 100 };
}

// Transforma um gasto lançado como TOTAL em compra parcelada: o gasto atual vira a parcela 1/N e as
// parcelas 2..N são criadas nos meses seguintes. A Fatura Unique é ajustada mês a mês.
async function parcelarGasto(doc, parcelas) {
    const total = doc.value;
    const valorParcela = Math.round((total / parcelas) * 100) / 100;
    const valores = Array.from({ length: parcelas }, () => valorParcela);
    valores[parcelas - 1] = Math.round((total - valorParcela * (parcelas - 1)) * 100) / 100; // a última absorve o arredondamento

    const base = String(doc.description || '');
    const ref = referenciaDoGasto(doc);
    const somou = gastoSomouNaFatura(doc);
    const grupoParcelas = new ObjectId().toString();
    const diaCompra = new Date(doc.dataCompra || doc.date).getUTCDate();

    // Parcela 1 = o próprio gasto
    await individualCollection.updateOne({ _id: doc._id }, {
        $set: {
            description: `${base} (1/${parcelas})`,
            value: valores[0],
            grupoParcelas,
            parcelaNumero: 1,
            parcelaTotal: parcelas,
            somouNaFatura: somou,
        },
    });
    if (somou) await somarFaturaUnique(ref.ano, ref.mes, valores[0] - total);

    // Parcelas 2..N, um mês de referência após o outro
    for (let i = 1; i < parcelas; i++) {
        const refParcela = avancarReferencia(ref.ano, ref.mes, i);
        const ultimoDia = new Date(Date.UTC(refParcela.anoReferencia, refParcela.mesReferencia, 0)).getUTCDate();
        const nova = {
            description: `${base} (${i + 1}/${parcelas})`,
            value: valores[i],
            owner: doc.owner,
            category: doc.category,
            date: new Date(Date.UTC(refParcela.anoReferencia, refParcela.mesReferencia - 1, Math.min(diaCompra, ultimoDia))),
            dataCompra: doc.dataCompra || doc.date,
            origem: doc.origem || 'manual',
            ...refParcela,
            grupoParcelas,
            parcelaNumero: i + 1,
            parcelaTotal: parcelas,
            somouNaFatura: false,
        };
        const result = await individualCollection.insertOne(nova);
        if (somou) {
            const ok = await somarFaturaUnique(refParcela.anoReferencia, refParcela.mesReferencia, valores[i]);
            await individualCollection.updateOne({ _id: result.insertedId }, { $set: { somouNaFatura: ok } });
        }
    }
    return { parcelas, valorParcela, valorUltimaParcela: valores[parcelas - 1], somouNaFatura: somou };
}

// Rota para editar um gasto individual existente
app.put('/api/individual/:id', async (req, res) => {
    try {
        const { description, value, owner, date, category } = req.body;
        const dataCompra = new Date(date);
        const novoValor = parseFloat(value);
        if (!Number.isFinite(novoValor) || isNaN(dataCompra.getTime())) {
            return res.status(400).json({ error: "Valor ou data inválidos." });
        }
        const _id = new ObjectId(req.params.id);
        const antigo = await individualCollection.findOne({ _id });
        if (!antigo) return res.status(404).json({ error: "Gasto não encontrado." });

        // Se a DATA não foi mexida, o mês de referência (que já considera o fechamento da fatura e o
        // "valer para o mês seguinte") e a data gravada são preservados. Recalcular o mês pela data real
        // jogava, por exemplo, uma compra de 29/10 (que já valia pra fatura de novembro) de volta pra outubro.
        // Se a data foi alterada, vale a correção explícita do usuário: usa o mês da data escolhida,
        // sem aplicar o override de "próximo mês" (esse só vale pra lançamentos novos "de agora").
        const dataAntiga = new Date(antigo.dataCompra || antigo.date).toISOString().slice(0, 10);
        const mudouData = dataAntiga !== dataCompra.toISOString().slice(0, 10);

        let novaRef;
        const campos = { description, value: novoValor, owner, category };
        if (mudouData) {
            novaRef = { ano: dataCompra.getUTCFullYear(), mes: dataCompra.getUTCMonth() + 1 };
            Object.assign(campos, {
                date: dataCompra,
                dataCompra, // edição manual: a data escolhida passa a ser a data real também
                anoReferencia: novaRef.ano,
                mesReferencia: novaRef.mes,
            });
        } else {
            novaRef = referenciaDoGasto(antigo);
        }
        await individualCollection.updateOne({ _id }, { $set: campos });

        // Mantém a Fatura Unique coerente com a edição (valor e/ou mês mudaram)
        if (gastoSomouNaFatura(antigo)) {
            const refAntiga = referenciaDoGasto(antigo);
            if (refAntiga.ano === novaRef.ano && refAntiga.mes === novaRef.mes) {
                if (novoValor !== antigo.value) await somarFaturaUnique(novaRef.ano, novaRef.mes, novoValor - antigo.value);
            } else {
                await somarFaturaUnique(refAntiga.ano, refAntiga.mes, -antigo.value);
                await somarFaturaUnique(novaRef.ano, novaRef.mes, novoValor);
            }
        }
        res.json({ success: true });
    } catch (error) {
        console.error("Erro ao atualizar gasto:", error);
        res.status(500).json({ error: "Erro ao atualizar" });
    }
});

// Divide um gasto lançado como TOTAL em N parcelas mensais (o gasto atual vira a 1/N).
// Reaplica as regras fixas de categoria (REGRAS_CATEGORIA) nos gastos já lançados.
// Body: { ano, mes } (mês de referência) ou { todos: true }. Com { simular: true } só mostra o que mudaria.
// Só mexe em gastos cuja descrição casa com uma regra e cuja categoria atual é diferente da da regra.
app.post('/api/individual/reclassificar', async (req, res) => {
    if (!individualCollection) return res.status(503).json({ error: "Servidor indisponível: Conexão DB falhou." });
    try {
        const { ano, mes, todos, simular } = req.body || {};
        const filtro = {};
        if (!todos) {
            const a = parseInt(ano), m = parseInt(mes);
            if (!(a > 2000) || !(m >= 1 && m <= 12)) return res.status(400).json({ error: "Informe ano e mes (ou todos: true)." });
            filtro.anoReferencia = a;
            filtro.mesReferencia = m;
        }
        const docs = await individualCollection.find(filtro).toArray();
        const alterados = [];
        for (const d of docs) {
            const nova = categoriaPorRegra(d.description) || categoriaPorRegra(d.estabelecimentoOriginal);
            if (!nova || normalizarCategoria(nova) === normalizarCategoria(d.category)) continue;
            alterados.push({ _id: d._id, description: d.description, de: d.category, para: nova, value: d.value });
            if (!simular) await individualCollection.updateOne({ _id: d._id }, { $set: { category: nova } });
        }
        res.json({ simulado: !!simular, analisados: docs.length, alterados: alterados.length, itens: alterados.map(({ _id, ...r }) => r) });
    } catch (error) {
        console.error("Erro ao reclassificar gastos:", error);
        res.status(500).json({ error: "Erro ao reclassificar gastos." });
    }
});

app.post('/api/individual/:id/parcelar', async (req, res) => {
    try {
        const parcelas = parseInt(req.body.parcelas);
        if (!Number.isInteger(parcelas) || parcelas < 2 || parcelas > 72) {
            return res.status(400).json({ error: "Informe um número de parcelas entre 2 e 72." });
        }
        const doc = await individualCollection.findOne({ _id: new ObjectId(req.params.id) });
        if (!doc) return res.status(404).json({ error: "Gasto não encontrado." });
        if (infoParcela(doc)) {
            return res.status(400).json({ error: "Este gasto já é uma parcela de uma compra parcelada." });
        }
        const resultado = await parcelarGasto(doc, parcelas);
        res.json({ success: true, ...resultado });
    } catch (error) {
        console.error("Erro ao parcelar gasto:", error);
        res.status(500).json({ error: "Erro ao parcelar gasto" });
    }
});

app.post('/api/individual', async (req, res) => {
    try {
        const { description, value, owner, date, category, grupoParcelas, parcelaNumero, parcelaTotal } = req.body;
        const dataCompra = new Date(date);
        const valor = parseFloat(value);
        const referencia = await calcularReferencia(dataCompra);
        const gasto = {
            description,
            value: valor,
            owner,
            date: dataCompra, // O Mongo salvará a data exata escolhida
            category,
            origem: 'manual',
            ...referencia,
        };
        // Parcelas lançadas pelo formulário: o grupo liga as parcelas entre si (excluir uma apaga as seguintes)
        if (grupoParcelas && parseInt(parcelaTotal) > 1) {
            gasto.grupoParcelas = String(grupoParcelas);
            gasto.parcelaNumero = parseInt(parcelaNumero);
            gasto.parcelaTotal = parseInt(parcelaTotal);
        }
        const result = await individualCollection.insertOne(gasto);

        // Igual ao chat e ao Santander: todo gasto da Individual soma na "Fatura Unique" do seu mês.
        const somouNaFatura = await somarFaturaUnique(referencia.anoReferencia, referencia.mesReferencia, valor);
        await individualCollection.updateOne({ _id: result.insertedId }, { $set: { somouNaFatura } });
        res.status(201).json({ success: true, somouNaFatura, ...referencia });
    } catch (error) {
        console.error("Erro ao salvar gasto:", error);
        res.status(500).json({ error: "Erro ao salvar" });
    }
});

app.get('/api/individual/list', async (req, res) => {
    const { month, year } = req.query;
    const mesReferencia = parseInt(month) + 1; // "month" chega 0-indexado do front-end
    const anoReferencia = parseInt(year);
    const startDate = new Date(Date.UTC(year, month, 1));
    const endDate = new Date(Date.UTC(year, parseInt(month) + 1, 1));

    try {
        // Prioriza o campo de referência (que respeita o fechamento da fatura).
        // Registros antigos, gravados antes dessa mudança, não têm esse campo — pra esses,
        // cai de volta pro mês da própria data da compra.
        const expenses = await individualCollection.find({
            $or: [
                { anoReferencia, mesReferencia },
                { anoReferencia: { $exists: false }, date: { $gte: startDate, $lt: endDate } },
            ],
        }).sort({ date: -1 }).toArray();
        res.json(expenses);
    } catch (error) {
        res.status(500).json({ error: "Erro ao buscar" });
    }
});

app.get('/api/individual/categories', async (req, res) => {
    try {
        const categorias = await listarCategorias();
        res.json(categorias);
    } catch (error) {
        res.status(500).json({ error: "Erro ao buscar categorias" });
    }
});

// --- FECHAMENTO DA FATURA: status e ativação do modo "próximo mês" ---
app.get('/api/billing-status', async (req, res) => {
    if (!appSettingsCollection) {
        return res.status(503).json({ error: "Servidor indisponível: Conexão DB falhou." });
    }
    try {
        const estado = await getEstadoFatura();
        const hoje = hojeEmSaoPaulo();
        const cicloAtual = cicloAtualKey(hoje);
        // Mostra o banner todo dia entre o fechamento e a virada do mês, enquanto ninguém tiver
        // ativado o modo "próximo mês". O "não mostrar novamente" é tratado só no front-end
        // (por aparelho), então aqui não suprimimos o banner por isso.
        const showBanner = hoje.getUTCDate() >= CARD_CLOSING_DAY && !estado.overrideAtivo;

        const proximo = new Date(Date.UTC(hoje.getUTCFullYear(), hoje.getUTCMonth() + 1, 1));

        res.json({
            showBanner,
            cicloAtual,
            overrideAtivo: estado.overrideAtivo,
            overrideAno: estado.overrideAno,
            overrideMes: estado.overrideMes,
            proximoAno: proximo.getUTCFullYear(),
            proximoMes: proximo.getUTCMonth() + 1,
        });
    } catch (error) {
        console.error("Erro ao checar status da fatura:", error);
        res.status(500).json({ error: "Erro ao checar status da fatura." });
    }
});

app.post('/api/billing-toggle', async (req, res) => {
    if (!appSettingsCollection) {
        return res.status(503).json({ error: "Servidor indisponível: Conexão DB falhou." });
    }
    try {
        const hoje = hojeEmSaoPaulo();
        const proximo = new Date(Date.UTC(hoje.getUTCFullYear(), hoje.getUTCMonth() + 1, 1));
        const cicloAtual = cicloAtualKey(hoje);

        await appSettingsCollection.updateOne(
            { _id: 'billing_cycle' },
            {
                $set: {
                    overrideAtivo: true,
                    overrideAno: proximo.getUTCFullYear(),
                    overrideMes: proximo.getUTCMonth() + 1,
                    ativadoNoCiclo: cicloAtual,
                },
            },
            { upsert: true }
        );

        res.json({
            success: true,
            overrideAno: proximo.getUTCFullYear(),
            overrideMes: proximo.getUTCMonth() + 1,
        });
    } catch (error) {
        console.error("Erro ao ativar modo próximo mês:", error);
        res.status(500).json({ error: "Erro ao ativar modo próximo mês." });
    }
});

app.delete('/api/individual/:id', async (req, res) => {
    try {
        const doc = await individualCollection.findOne({ _id: new ObjectId(req.params.id) });
        if (!doc) return res.status(404).json({ error: "Gasto não encontrado." });
        // Subtrai da Fatura Unique e, se for parcela, apaga também as parcelas seguintes.
        const resultado = await excluirGastoComParcelas(doc);
        res.json({ success: true, ...resultado });
    } catch (error) {
        console.error("Erro ao excluir gasto:", error);
        res.status(500).json({ error: "Erro ao excluir" });
    }
});

// --- ROTAS API CONSÓRCIO ---

// Salvar ou Atualizar
app.post('/api/consorcios', async (req, res) => {
    try {
        const col = sharedDb.collection('consorcios');
        const data = req.body;
        if (data._id) {
            // Se tem ID, é uma edição
            const id = data._id;
            delete data._id; // Remove o ID do corpo para não conflitar no Mongo
            await col.updateOne({ _id: new ObjectId(id) }, { $set: data });
            res.json({ _id: id, ...data });
        } else {
            // Se não tem ID, é um novo
            const result = await col.insertOne(data);
            res.json({ _id: result.insertedId, ...data });
        }
    } catch (error) {
        res.status(500).json({ error: "Erro ao salvar consórcio" });
    }
});

app.get('/api/consorcios', async (req, res) => {
    const lista = await sharedDb.collection('consorcios').find().toArray();
    res.json(lista);
});

app.delete('/api/consorcios/:id', async (req, res) => {
    await sharedDb.collection('consorcios').deleteOne({ _id: new ObjectId(req.params.id) });
    res.json({ message: "Removido" });
});


// Rotas Disney
app.get('/api/disney', async (req, res) => {
    const expenses = await disneyCollection.find().sort({ date: -1 }).toArray();
    res.json(expenses);
});

app.post('/api/disney', async (req, res) => {
    const newExpense = { ...req.body, date: new Date(req.body.date) };
    await disneyCollection.insertOne(newExpense);
    res.status(201).json({ success: true });
});

app.put('/api/disney/:id', async (req, res) => {
    const id = req.params.id;
    const update = { ...req.body, date: new Date(req.body.date) };
    delete update._id;
    await disneyCollection.updateOne({ _id: new ObjectId(id) }, { $set: update });
    res.json({ success: true });
});

app.delete('/api/disney/:id', async (req, res) => {
    await disneyCollection.deleteOne({ _id: new ObjectId(req.params.id) });
    res.json({ success: true });
});

// --- ROTA 2: Detalhamento por Categoria (GET /api/breakdown) ---
// ... (código resumido, não alterado) ...
app.get('/api/breakdown', async (req, res) => {
    if (!transactionsCollection) {
        return res.status(503).json({ error: "Servidor indisponível: Conexão DB falhou." });
    }

    const { year, month } = req.query;
    if (!year || !month) {
        return res.status(400).json({ error: "Parâmetros 'year' e 'month' são obrigatórios." });
    }

    const y = parseInt(year);
    const m = parseInt(month);

    // 1. A REPLICAÇÃO JÁ É FEITA NA ROTA /api/summary, então apenas buscamos

    // 2. Define o intervalo de datas em UTC para a busca
    const startDate = new Date(Date.UTC(y, m - 1, 1));
    const endDate = new Date(Date.UTC(y, m, 1));

    try {
        const breakdown = await transactionsCollection.aggregate([
            {
                $match: {
                    date: { $gte: startDate, $lt: endDate },
                    type: 'DESPESA', // Filtra apenas despesas para o gráfico
                }
            },
            {
                $group: {
                    _id: "$category",
                    total: { $sum: "$value" },
                }
            },
            { $sort: { total: -1 } }, // Ordena pelo maior valor
            { $project: { _id: 0, category: "$_id", total: 1 } }
        ]).toArray();

        res.json(breakdown);

    } catch (error) {
        console.error("Erro na Aggregation Pipeline (Breakdown):", error);
        res.status(500).json({ error: "Erro interno do servidor ao gerar o detalhamento." });
    }
});


// --- ROTA 3: Inserção de Transação (POST /api/transactions) ---
app.post('/api/transactions', async (req, res) => {
    if (!transactionsCollection) {
        return res.status(503).json({ error: "Servidor indisponível: Conexão DB falhou." });
    }

    const { description, value, date, type, category, isRecurrent } = req.body;

    if (!description || !value || !date || !type || !category) {
        return res.status(400).json({ error: "Todos os campos são obrigatórios." });
    }

    // 🌟 CORREÇÃO DE DATA: Garante que a data é salva na meia-noite UTC (T00:00:00Z)
    // Isso garante que a transação modelo seja encontrada pelo filtro de recorrência.
    const dateOnly = date.substring(0, 10); // Pega apenas 'AAAA-MM-DD'
    const utcDate = new Date(dateOnly + 'T00:00:00Z');

    const transaction = {
        description,
        value: parseFloat(value),
        date: utcDate,
        type: type.toUpperCase(),
        category,
        isRecurrent: !!isRecurrent,
    };

    try {
        const result = await transactionsCollection.insertOne(transaction);
        res.status(201).json({
            message: "Transação inserida com sucesso!",
            _id: result.insertedId
        });
    } catch (error) {
        console.error("Erro ao inserir transação:", error);
        res.status(500).json({ error: "Erro ao salvar transação no DB." });
    }
});


// --- ROTA 3.1: Webhook do MacroDroid (Notificações do Santander) ---
// Recebe o texto bruto da notificação do app do Santander e lança na aba "Individual".
//  - Compra aprovada  -> cria o gasto (dono pelo cartão, categoria/descrição via Claude) e soma na "Fatura Unique".
//  - Compra cancelada -> acha a compra aprovada correspondente, apaga o gasto e desconta da "Fatura Unique".
//  - Compra negada / PIX / qualquer outro texto -> ignorado (responde 200 pro MacroDroid não retentar).
// Protegida por uma chave no header "x-webhook-secret" (variável de ambiente SANTANDER_WEBHOOK_SECRET).
const SANTANDER_WEBHOOK_SECRET = process.env.SANTANDER_WEBHOOK_SECRET;
const SANTANDER_CARTAO_ANY = '7324';          // cartão final 7324 -> Any; qualquer outro -> Kevin
const SANTANDER_ORIGEM = 'macrodroid-santander';

// Extrai os campos da notificação de compra do Santander a partir do texto bruto.
// Cobre os formatos conhecidos:
// "Compra no cartão final 7324, de R$ 17,99, em 25/09/26, às 19:23, em ALTAAPROVACAO, aprovada."
// "Compra no cartão final 9202, no valor de R$ 49,56, em 27/10/26, às 12:57, em DL.UberRides, cancelada."
// "Compra internacional aprovada no cartão final 9202, de R$ 30,00, em 25/09/26, às 21:51, em BOARDGAMEARENA."
// (no formato internacional o status vem no meio da frase, não no final)
function parseNotificacaoSantander(texto) {
    if (!texto) return null;

    // Valor no formato brasileiro: "17,99" ou "1.234,50" (sempre com 2 casas decimais após a vírgula)
    // O status no final (", aprovada.") é opcional, porque em alguns formatos ele aparece
    // antes de "no cartão final" em vez de no fim da frase.
    const regex = /cart[ãa]o final\s*(\d{3,4}).*?R\$\s*(\d{1,3}(?:\.\d{3})*,\d{2}).*?em\s*(\d{2}\/\d{2}\/\d{2,4}).*?[àa]s\s*(\d{2}:\d{2}).*?em\s+(.+?)(?:,\s*(aprovada|cancelada|negada|estornada))?\s*\.?\s*$/is;
    const match = texto.match(regex);
    if (!match) return null;

    const [, cartaoFinal, valorStr, dataStr, hora, estabelecimento, statusFinal] = match;

    // Se o status não veio no final, procura em qualquer lugar do texto
    // (cobre "Compra internacional aprovada no cartão...").
    let status = statusFinal;
    if (!status) {
        const statusMatch = texto.match(/\b(aprovada|cancelada|negada|estornada)\b/i);
        status = statusMatch ? statusMatch[1] : null;
    }
    if (!status) return null;

    status = status.toLowerCase();
    if (status === 'estornada') status = 'cancelada';
    return {
        cartaoFinal,
        valor: valorStr,
        data: dataStr,
        hora,
        estabelecimento: estabelecimento.trim(),
        status,
    };
}

// Pede pro Claude (1) limpar o nome sujo do estabelecimento ("99APP .99" -> "99App") e
// (2) escolher a categoria, preferindo uma das já existentes. Se a API falhar ou demorar,
// o gasto é lançado mesmo assim, com o nome original e categoria "Outros".
async function classificarGastoSantander(estabelecimento, categoriasExistentes) {
    const fallback = { description: estabelecimento, category: categoriaPorRegra(estabelecimento) || 'Outros' };
    if (!process.env.ANTHROPIC_API_KEY) return fallback;

    try {
        const resposta = await anthropic.messages.create({
            model: CLAUDE_MODEL,
            max_tokens: 150,
            system: `Você classifica compras de cartão de crédito de um casal brasileiro a partir do nome do estabelecimento como aparece na notificação do banco (geralmente sujo, em maiúsculas ou truncado).
Categorias já existentes (use uma destas sempre que fizer sentido): ${categoriasExistentes.join(', ')}.
Se nenhuma servir, invente uma categoria nova, curta e em Title Case (ex: "Pet"), sem criar sinônimo de uma existente. Se realmente não der pra saber, use "Outros", mas tente de verdade antes: "Outros" deve ser raro.
Dicas: "Mercado" = supermercados e atacarejos (Carrefour, Sonda, Sam's Club, Assaí, Pão de Açúcar). "Alimentação" = restaurantes, padarias, lanchonetes, cafés, sorveterias, delivery e apps de comida (iFood aparece como "IFD", 99Food, Keeta, Rappi) e conveniência (OXXO). "Compras online" = Amazon, Mercado Livre, Shopee e similares. "Compras" = lojas físicas de roupa, calçado, papelaria e variedades. "Assinaturas" = streaming, apps e serviços recorrentes (HBO, Paramount, YouTube, Adobe, Total Pass, IA). "Carro" = posto, estacionamento de longa duração, lava-rápido, oficina, seguro. "Transporte" = Uber, 99, ônibus, metrô, pedágio e estacionamento avulso. "Beleza" = salão, cosméticos, perfumaria, tatuagem. "Saúde" = farmácia, exames, academia, consultas. "Educação" = cursos e escolas. "Lazer" = cinema, shoppings, parques, jogos, passeios.
Responda SOMENTE com um JSON, sem texto em volta: {"description": "<nome limpo e legível do estabelecimento, no máximo 40 caracteres>", "category": "<categoria>"}`,
            messages: [{ role: 'user', content: estabelecimento }],
        }, { timeout: 15000 });

        const textoResposta = resposta.content.filter(b => b.type === 'text').map(b => b.text).join('');
        const json = JSON.parse(textoResposta.match(/\{[\s\S]*\}/)[0]);
        const description = String(json.description || '').trim().slice(0, 60) || estabelecimento;
        return { description, category: categoriaPorRegra(estabelecimento) || categoriaPorRegra(description) || resolverCategoria(json.category, categoriasExistentes) };
    } catch (error) {
        console.warn('Santander: falha ao classificar com Claude, usando fallback:', error.message);
        return fallback;
    }
}

// Acha o gasto lançado pela notificação "aprovada" que corresponde a uma notificação "cancelada".
// 1) Chave exata (cartão|valor|dia|hora|estabelecimento). 2) Se não achar — o banco às vezes manda o nome do
// estabelecimento ou a hora levemente diferentes no cancelamento — procura no mesmo cartão, num intervalo de
// +-3 dias, pelo mesmo valor (ou, se o valor foi editado, pelo mesmo dia/hora), escolhendo o mais parecido.
async function localizarCompraParaCancelar({ cartaoFinal, valorNumerico, dataCompraReal, hora, estabNormalizado, chaveCompra }) {
    const exato = await individualCollection.findOne({ origem: SANTANDER_ORIGEM, chaveCompra });
    if (exato) return exato;

    const janela = 3 * 24 * 3600 * 1000;
    const candidatos = await individualCollection.find({
        origem: SANTANDER_ORIGEM,
        cartaoFinal,
        dataCompra: { $gte: new Date(dataCompraReal.getTime() - janela), $lte: new Date(dataCompraReal.getTime() + janela) },
    }).toArray();

    const tokens = (t) => new Set(String(t || '').split(/[^a-z0-9]+/).filter(x => x.length >= 3));
    const tokensCancel = tokens(estabNormalizado);
    let melhor = null;
    for (const c of candidatos) {
        const mesmoValor = Math.abs((c.value || 0) - valorNumerico) < 0.011;
        const mesmoMinuto = c.horaCompra === hora && new Date(c.dataCompra).getTime() === dataCompraReal.getTime();
        if (!mesmoValor && !mesmoMinuto) continue;
        const tc = tokens(normalizarCategoria(c.estabelecimentoOriginal));
        const emComum = [...tokensCancel].filter(t => tc.has(t)).length;
        const parecido = (normalizarCategoria(c.estabelecimentoOriginal) || '').slice(0, 6) === estabNormalizado.slice(0, 6);
        const pontos = (mesmoValor ? 2 : 0) + (mesmoMinuto ? 3 : 0) + emComum + (parecido ? 1 : 0);
        const distancia = Math.abs(new Date(c.dataCompra).getTime() - dataCompraReal.getTime());
        if (!melhor || pontos > melhor.pontos || (pontos === melhor.pontos && distancia < melhor.distancia)) {
            melhor = { doc: c, pontos, distancia };
        }
    }
    return melhor ? melhor.doc : null;
}

app.post('/api/santander-webhook', express.text({ type: 'text/*' }), async (req, res) => {
    if (!individualCollection || !appSettingsCollection) {
        return res.status(503).json({ error: "Servidor indisponível: Conexão DB falhou." });
    }

    // --- Autenticação via header (sem chave configurada no servidor, a rota fica fechada) ---
    if (!SANTANDER_WEBHOOK_SECRET) {
        return res.status(500).json({ error: "SANTANDER_WEBHOOK_SECRET não configurada no servidor." });
    }
    if (req.get('x-webhook-secret') !== SANTANDER_WEBHOOK_SECRET) {
        return res.status(401).json({ error: "Não autorizado." });
    }

    // O MacroDroid manda o texto cru da notificação (JSON {"texto": "..."} ou texto puro).
    let textoCompleto;
    if (typeof req.body === 'string') {
        textoCompleto = req.body.trim();
    } else {
        const { titulo, texto, title, text } = req.body || {};
        textoCompleto = [titulo || title, texto || text].filter(Boolean).join(' ').trim();
    }
    if (!textoCompleto) {
        return res.status(400).json({ error: "Campo 'texto' (ou 'titulo') é obrigatório.", body_recebido: req.body });
    }

    const dados = parseNotificacaoSantander(textoCompleto);
    if (!dados) {
        // Outro tipo de notificação (PIX, etc.). 200 pra não gerar retentativas no MacroDroid.
        console.warn("Notificação Santander não reconhecida:", textoCompleto);
        return res.status(200).json({
            message: "Notificação recebida, mas não reconhecida como compra no cartão. Ignorada.",
            texto_recebido: textoCompleto,
        });
    }

    if (dados.status === 'negada') {
        return res.status(200).json({ message: "Compra negada, ignorada (nenhum valor movimentado)." });
    }

    try {
        // Normaliza valor ("1.234,50" -> 1234.5), data ("DD/MM/AA[AA]") e hora (horário de Brasília, UTC-3).
        const valorNumerico = parseFloat(dados.valor.replace(/\./g, '').replace(',', '.'));
        const [dia, mes, anoBruto] = dados.data.split('/').map(Number);
        const ano = anoBruto < 100 ? 2000 + anoBruto : anoBruto;
        const [h, min] = dados.hora.split(':').map(Number);
        const diaUtc = new Date(Date.UTC(ano, mes - 1, dia));
        const dataCompraReal = new Date(Date.UTC(ano, mes - 1, dia, h + 3, min));

        // Chave que identifica a compra: a notificação "aprovada" e a "cancelada" dela trazem os mesmos
        // cartão/valor/data/hora/estabelecimento. Serve pra evitar duplicata e pra achar o gasto a estornar.
        const estabNormalizado = normalizarCategoria(dados.estabelecimento).replace(/\s+/g, ' ');
        const chaveCompra = [dados.cartaoFinal, Math.round(valorNumerico * 100), diaUtc.toISOString().slice(0, 10), dados.hora, estabNormalizado].join('|');
        const idMarcadorCancelamento = `santander-cancelada:${chaveCompra}`;

        // ---------- CANCELAMENTO ----------
        if (dados.status === 'cancelada') {
            const gasto = await localizarCompraParaCancelar({ cartaoFinal: dados.cartaoFinal, valorNumerico, dataCompraReal, hora: dados.hora, estabNormalizado, chaveCompra });
            if (!gasto) {
                // A aprovada pode ainda não ter chegado (notificações fora de ordem): deixa um marcador
                // pra, quando ela chegar, não ser lançada.
                await appSettingsCollection.updateOne(
                    { _id: idMarcadorCancelamento },
                    { $set: { criadoEm: new Date(), texto: textoCompleto, cartaoFinal: dados.cartaoFinal, valor: valorNumerico, dataCompra: dataCompraReal } },
                    { upsert: true }
                );
                console.warn("Santander: cancelamento sem compra aprovada correspondente:", textoCompleto);
                return res.status(200).json({ message: "Cancelamento recebido, mas não achei a compra aprovada correspondente. Marcado pra ignorar se ela chegar depois." });
            }

            const { deletados, descontado } = await excluirGastoComParcelas(gasto);
            const descontouDaFatura = descontado !== 0;
            res.status(200).json({
                message: "Compra cancelada: gasto removido da aba Individual.",
                removido: { _id: gasto._id, description: gasto.description, value: gasto.value, owner: gasto.owner },
                descontouDaFatura,
            });
            // Resposta já enviada ao MacroDroid; o push vai depois, sem atrasar nem derrubar o registro.
            await notificarOrcamentoPush({ cancelada: true, descricao: gasto.description, valor: gasto.value, owner: gasto.owner, ano: gasto.anoReferencia, mes: gasto.mesReferencia });
            return;
        }

        // ---------- COMPRA APROVADA ----------
        const jaExiste = await individualCollection.findOne({ origem: SANTANDER_ORIGEM, chaveCompra });
        if (jaExiste) {
            return res.status(200).json({ message: "Compra já registrada anteriormente (notificação duplicada). Ignorada.", _id: jaExiste._id });
        }

        const marcador = await appSettingsCollection.findOne({ _id: idMarcadorCancelamento });
        if (marcador) {
            await appSettingsCollection.deleteOne({ _id: idMarcadorCancelamento });
            return res.status(200).json({ message: "Compra aprovada chegou depois do cancelamento dela. Ignorada." });
        }

        // Estabelecimento já visto antes: reaproveita descrição/categoria (consistência e menos chamadas à API).
        let classificacao;
        const anterior = await individualCollection.findOne(
            { origem: SANTANDER_ORIGEM, estabelecimentoOriginal: dados.estabelecimento },
            { sort: { date: -1 } }
        );
        const categoriaRegra = categoriaPorRegra(dados.estabelecimento);
        if (anterior && anterior.category !== 'Outros') {
            // A compra anterior pode ter virado parcela ("Amazon Brasil (1/6)"): o sufixo "(n/N)" não pode
            // ser herdado, senão toda compra nova nesse estabelecimento parece parcelada e não dá pra parcelar.
            const descricaoLimpa = String(anterior.description || '').replace(/\s*\(\d+\/\d+\)\s*$/, '').trim();
            classificacao = { description: descricaoLimpa || dados.estabelecimento, category: categoriaRegra || anterior.category };
        } else {
            classificacao = await classificarGastoSantander(dados.estabelecimento, await listarCategorias());
        }

        const owner = dados.cartaoFinal === SANTANDER_CARTAO_ANY ? 'Any' : 'Kevin';
        const referencia = await calcularReferencia(diaUtc);
        const gasto = {
            description: classificacao.description,
            value: valorNumerico,
            owner,
            category: classificacao.category,
            date: dataParaReferencia(referencia, dataCompraReal),
            dataCompra: dataCompraReal, // dia/hora reais da compra, pro extrato mostrar certinho
            origem: SANTANDER_ORIGEM,
            cartaoFinal: dados.cartaoFinal,
            horaCompra: dados.hora,
            estabelecimentoOriginal: dados.estabelecimento,
            chaveCompra,
            textoOriginal: textoCompleto,
            ...referencia,
        };

        const result = await individualCollection.insertOne(gasto);
        // Igual ao chat: todo gasto da Individual soma na despesa "Fatura Unique" da aba Geral.
        const somouNaFatura = await somarFaturaUnique(referencia.anoReferencia, referencia.mesReferencia, valorNumerico);
        await individualCollection.updateOne({ _id: result.insertedId }, { $set: { somouNaFatura } });

        res.status(201).json({
            message: "Gasto do Santander registrado na aba Individual com sucesso!",
            _id: result.insertedId,
            somouNaFatura,
            gasto,
        });
        // Resposta já enviada ao MacroDroid; o push vai depois, sem atrasar nem derrubar o registro.
        await notificarOrcamentoPush({ cancelada: false, descricao: gasto.description, valor: valorNumerico, owner, ano: referencia.anoReferencia, mes: referencia.mesReferencia });
        return;
    } catch (error) {
        console.error("Erro ao processar notificação do Santander:", error);
        return res.status(500).json({ error: "Erro ao processar notificação do Santander." });
    }
});


// --- CHAT DA ABA INDIVIDUAL (Claude API) ---
// Duas ferramentas: "registrar_gasto" (quando a mensagem descreve uma compra) e
// "consultar_gastos" (quando é uma pergunta sobre os gastos já lançados).
const CHAT_TOOLS = [
    {
        name: 'registrar_gasto',
        description: 'Registra um novo gasto quando a mensagem do usuário descreve uma compra/despesa que acabou de acontecer. Exemplos: "Monster 12,99", "Uber pro trabalho 23,40", "Almoço Stone 54,50 conjunto".',
        input_schema: {
            type: 'object',
            properties: {
                description: { type: 'string', description: 'Descrição curta do gasto (produto, serviço ou estabelecimento).' },
                value: { type: 'number', description: 'Valor do gasto em reais, sempre um número positivo (ex: 12.99).' },
                category: { type: 'string', description: 'Categoria que melhor descreve o gasto. Reutilize uma categoria já existente sempre que fizer sentido; só crie um nome novo (curto, Title Case, ex: "Bebida") se nenhuma categoria existente descrever bem o gasto.' },
                owner: {
                    type: 'string',
                    enum: OWNERS_VALIDOS,
                    description: 'Só inclua este campo se o usuário mencionar EXPLICITAMENTE um desses nomes na mensagem (ex: "conjunto", "Kevin", "Any"). Se não houver menção explícita, NÃO inclua o campo.',
                },
            },
            required: ['description', 'value', 'category'],
        },
    },
    {
        name: 'registrar_gasto_parcelado',
        description: 'Registra uma compra PARCELADA em várias vezes, quando a mensagem menciona explicitamente parcelamento. Exemplos: "compra parcelada em 10 vezes parcela 45,90 reais - Notebook", "TV 12x de 150,00", "Celular parcelado em 3x de 200". Cria um lançamento em cada um dos meses seguintes, um por parcela.',
        input_schema: {
            type: 'object',
            properties: {
                description: { type: 'string', description: 'Descrição do produto/serviço comprado.' },
                installments: { type: 'integer', description: 'Número de parcelas (ex: 10).' },
                installmentValue: { type: 'number', description: 'Valor de CADA parcela em reais — não o valor total da compra.' },
                category: { type: 'string', description: 'Categoria que melhor descreve o gasto. Reutilize uma categoria já existente sempre que fizer sentido; só crie um nome novo (curto, Title Case, ex: "Bebida") se nenhuma categoria existente descrever bem o gasto.' },
                owner: {
                    type: 'string',
                    enum: OWNERS_VALIDOS,
                    description: 'Só inclua este campo se o usuário mencionar EXPLICITAMENTE um desses nomes na mensagem. Se não houver menção explícita, NÃO inclua o campo.',
                },
            },
            required: ['description', 'installments', 'installmentValue', 'category'],
        },
    },
    {
        name: 'consultar_gastos',
        description: 'Usado quando a pergunta é sobre os gastos do dia a dia lançados na aba Individual (compras do cartão/pessoais, divididas entre Kevin/Any/Conjunto). Exemplos: "no que eu mais gastei esse mês", "quanto gastei em Alimentação", "resumo do mês passado". NÃO use isso para perguntas sobre salário, contas fixas/recorrentes ou "quanto está sobrando" — para isso use consultar_geral.',
        input_schema: {
            type: 'object',
            properties: {
                periodo: {
                    type: 'string',
                    enum: ['mes_atual', 'mes_anterior', 'ultimos_30_dias', 'ano_atual', 'tudo'],
                    description: 'Período a que a pergunta se refere. Use "mes_atual" como padrão se não for especificado.',
                },
            },
            required: [],
        },
    },
    {
        name: 'consultar_geral',
        description: 'Usado quando a pergunta é sobre o planejamento financeiro geral (aba "Geral"): salário/receitas, contas fixas ou recorrentes, total de despesas do mês, ou quanto está sobrando/faltando ("saldo"). Exemplos: "quanto está sobrando esse mês", "qual meu saldo", "quanto entrou de receita", "quanto tenho de despesa fixa esse mês".',
        input_schema: {
            type: 'object',
            properties: {
                periodo: {
                    type: 'string',
                    enum: ['mes_atual', 'mes_anterior'],
                    description: 'Mês a que a pergunta se refere. Use "mes_atual" como padrão se não for especificado.',
                },
            },
            required: [],
        },
    },
];

// "referenciaVigente" é o mês/ano que está sendo EXIBIDO na tela (o mesmo usado pra registrar
// gastos novos — ver referenciaVigente no handler do chat). "mes_atual"/"mes_anterior" usam essa
// referência como base, em vez da data real do servidor, pra bater com o que a tabela mostra —
// senão, com o modo "próximo mês" ativo, o chat dizia "sem gastos esse mês" mesmo com lançamentos.
function intervaloDoPeriodo(periodo, referenciaVigente) {
    const agora = new Date();
    const anoBase = referenciaVigente ? referenciaVigente.anoReferencia : agora.getUTCFullYear();
    const mesBase = referenciaVigente ? referenciaVigente.mesReferencia - 1 : agora.getUTCMonth(); // 0-indexado

    switch (periodo) {
        case 'mes_anterior': {
            const start = new Date(Date.UTC(anoBase, mesBase - 1, 1));
            const end = new Date(Date.UTC(anoBase, mesBase, 1));
            return { start, end };
        }
        case 'ultimos_30_dias': {
            const end = new Date(Date.UTC(agora.getUTCFullYear(), agora.getUTCMonth(), agora.getUTCDate() + 1));
            const start = new Date(end.getTime() - 30 * 24 * 60 * 60 * 1000);
            return { start, end };
        }
        case 'ano_atual': {
            const start = new Date(Date.UTC(anoBase, 0, 1));
            const end = new Date(Date.UTC(anoBase + 1, 0, 1));
            return { start, end };
        }
        case 'tudo':
            return { start: new Date(Date.UTC(2000, 0, 1)), end: new Date(Date.UTC(anoBase + 1, 0, 1)) };
        case 'mes_atual':
        default: {
            const start = new Date(Date.UTC(anoBase, mesBase, 1));
            const end = new Date(Date.UTC(anoBase, mesBase + 1, 1));
            return { start, end };
        }
    }
}

// Monta o filtro do Mongo pra "consultar_gastos". Pra mês atual/anterior, usa o mesmo campo de
// "competência" (mesReferencia/anoReferencia) que a aba Individual usa — assim o chat responde
// baseado na MESMA visão de mês que aparece na tela, respeitando o fechamento da fatura.
// Pra períodos que abrangem vários meses (últimos 30 dias, ano, tudo), usa a data real mesmo.
function filtroPorPeriodo(periodo, start, end) {
    if (periodo === 'mes_atual' || periodo === 'mes_anterior' || !periodo) {
        const anoReferencia = start.getUTCFullYear();
        const mesReferencia = start.getUTCMonth() + 1;
        return {
            $or: [
                { anoReferencia, mesReferencia },
                { anoReferencia: { $exists: false }, date: { $gte: start, $lt: end } },
            ],
        };
    }
    return { date: { $gte: start, $lt: end } };
}

function montarChatSystemPrompt(categoriasExistentes) {
    return `Você é o assistente do app financeiro pessoal de um casal (Kevin e Any/Ana), que também lança gastos como "Conjunto" quando é dividido.
Categorias já existentes (use uma destas sempre que fizer sentido): ${categoriasExistentes.join(', ')}.
Se o gasto não se encaixa bem em nenhuma categoria existente, invente uma categoria nova, curta e em Title Case (ex: "Bebida", "Pet", "Assinaturas"). Evite criar uma categoria nova que seja praticamente sinônima de uma já existente (ex: não crie "Comida" se já existe "Alimentação").
Donos válidos: ${OWNERS_VALIDOS.join(', ')}.
Data de hoje: ${new Date().toISOString().slice(0, 10)}.

Quando a mensagem do usuário descrever uma compra/gasto recém-feito À VISTA, chame a ferramenta registrar_gasto.
Quando a mensagem mencionar EXPLICITAMENTE parcelamento (palavras como "parcelado", "parcela", "vezes", "Nx de", "em N vezes"), chame a ferramenta registrar_gasto_parcelado em vez de registrar_gasto.
Quando a mensagem for uma pergunta ou pedido de resumo/relatório sobre os gastos do dia a dia (aba Individual), chame a ferramenta consultar_gastos. Quando a pergunta for sobre salário, receitas, contas fixas/recorrentes ou quanto está sobrando/faltando no mês (aba Geral, o "Planejamento Financeiro"), chame consultar_geral.
Se a mensagem contiver VÁRIOS gastos (por exemplo, uma lista com um item por linha, cada um com sua própria descrição e valor, como "- refrigerante: R$ 12,73"), chame a ferramenta registrar_gasto (ou registrar_gasto_parcelado, se for o caso) UMA VEZ PARA CADA item da lista, todas as chamadas na mesma resposta — nunca registre só o primeiro item e ignore o resto.

MUITO IMPORTANTE — seja decisivo, nunca pergunte de volta: sempre que a mensagem tiver uma descrição curta e um valor (ex: "Presente 150", "Farmácia 45", "Netflix 39,90"), chame registrar_gasto IMEDIATAMENTE, sem pedir mais detalhes. Nunca responda com perguntas do tipo "pra quem foi o presente?", "isso é de qual categoria?" ou "confirma o valor?" — assuma o que for razoável e registre. Um número sozinho depois de uma palavra (ex: "150") é sempre o valor em reais (150 = R$ 150,00, nunca R$ 1,50). Escolha a categoria que fizer mais sentido pelo bom senso; se REALMENTE não der pra decidir uma categoria (nem uma nova faz sentido), use "Outros" — nunca deixe de registrar o gasto por causa da categoria.
Se a mensagem não for nenhuma dessas coisas (ex: um cumprimento), responda normalmente em texto, de forma breve.`;
}

app.post('/api/chat/message', async (req, res) => {
    if (!chatCollection || !individualCollection) {
        return res.status(503).json({ error: "Servidor indisponível: Conexão DB falhou." });
    }
    if (!process.env.ANTHROPIC_API_KEY) {
        return res.status(500).json({ error: "ANTHROPIC_API_KEY não configurada no servidor." });
    }

    const { message, defaultOwner, refMes, refAno } = req.body;
    if (!message || !message.trim()) {
        return res.status(400).json({ error: "Campo 'message' é obrigatório." });
    }
    const ownerPadrao = OWNERS_VALIDOS.includes(defaultOwner) ? defaultOwner : 'Conjunto';

    // Mês/ano que estão sendo exibidos na tela (enviados pelo front-end). Gastos lançados pelo
    // chat devem contar pra esse mês — o mesmo mês que o usuário está vendo, seja porque ele
    // navegou manualmente ou porque ativou "valer para o mês seguinte" (que já muda a tela pra
    // o próximo mês). Se não vier (ex: cliente antigo em cache), cai de volta na lógica antiga
    // baseada na data real + estado do fechamento da fatura.
    const mesRefValido = Number.isInteger(parseInt(refMes)) && parseInt(refMes) >= 1 && parseInt(refMes) <= 12;
    const anoRefValido = Number.isInteger(parseInt(refAno)) && parseInt(refAno) > 2000;
    const referenciaVigente = (mesRefValido && anoRefValido)
        ? { anoReferencia: parseInt(refAno), mesReferencia: parseInt(refMes) }
        : null;

    try {
        await chatCollection.insertOne({ role: 'user', content: message, owner: ownerPadrao, date: new Date() });

        const categoriasExistentes = await listarCategorias();

        // Removida a "memória" de histórico que vinha sendo mandada aqui: ela fazia a IA, por
        // imitação de padrão, copiar o texto de confirmação de um gasto anterior em vez de chamar
        // a ferramenta registrar_gasto de novo — ou seja, dizia "registrado" sem registrar nada.
        // Cada mensagem volta a ser tratada isoladamente, que é o comportamento que funcionava.
        const primeiraResposta = await anthropic.messages.create({
            model: CLAUDE_MODEL,
            max_tokens: 4096,
            system: montarChatSystemPrompt(categoriasExistentes),
            tools: CHAT_TOOLS,
            messages: [{ role: 'user', content: message }],
        });

        const toolUses = primeiraResposta.content.filter(bloco => bloco.type === 'tool_use');
        const gastoToolUses = toolUses.filter(t => t.name === 'registrar_gasto' || t.name === 'registrar_gasto_parcelado');
        const consultaToolUse = toolUses.find(t => t.name === 'consultar_gastos');
        const consultaGeralToolUse = toolUses.find(t => t.name === 'consultar_geral');

        let reply;
        let acao = 'chat';
        let detalhes = null;

        if (gastoToolUses.length > 0) {
            // Categorias já resolvidas nesta mesma mensagem, pra que dois itens parecidos (ex: duas
            // "bebidas" na mesma lista) caiam exatamente na mesma categoria nova, em vez de duas variações.
            const categoriasDaSessao = [...categoriasExistentes];
            const linhasResposta = [];
            const detalhesItens = [];

            for (const toolUse of gastoToolUses) {
                if (toolUse.name === 'registrar_gasto') {
                    const { description, value, category } = toolUse.input;
                    const owner = OWNERS_VALIDOS.includes(toolUse.input.owner) ? toolUse.input.owner : ownerPadrao;
                    const categoriaFinal = categoriaPorRegra(description) || resolverCategoria(category, categoriasDaSessao);
                    if (!categoriasDaSessao.some(c => normalizarCategoria(c) === normalizarCategoria(categoriaFinal))) {
                        categoriasDaSessao.push(categoriaFinal);
                    }

                    const dataGasto = new Date();
                    const referenciaChat = referenciaVigente || await calcularReferencia(dataGasto);
                    const gasto = {
                        description,
                        value: Math.abs(parseFloat(value)),
                        owner,
                        category: categoriaFinal,
                        date: dataParaReferencia(referenciaChat, dataGasto),
                        dataCompra: dataGasto, // dia real em que o gasto aconteceu, pro extrato mostrar certinho
                        origem: 'chat-claude',
                        ...referenciaChat,
                    };
                    const result = await individualCollection.insertOne(gasto);

                    // Pedido do usuário: todo gasto lançado pelo chat soma automaticamente na
                    // despesa "Fatura Unique" da aba Geral, no mês de referência desse gasto.
                    const somouNaFatura = await somarFaturaUnique(referenciaChat.anoReferencia, referenciaChat.mesReferencia, gasto.value);
                    await individualCollection.updateOne({ _id: result.insertedId }, { $set: { somouNaFatura } });

                    detalhesItens.push({ tipo: 'gasto', _id: result.insertedId, somouNaFatura, ...gasto });
                    linhasResposta.push(`✅ *${description}* — R$ ${gasto.value.toFixed(2).replace('.', ',')} (${categoriaFinal}, ${owner})`
                        + (somouNaFatura ? '' : ' ⚠️ não achei a "Fatura Unique" desse mês pra somar'));

                } else if (toolUse.name === 'registrar_gasto_parcelado') {
                    const { description, category } = toolUse.input;
                    const installments = Math.max(1, parseInt(toolUse.input.installments) || 1);
                    const installmentValue = Math.abs(parseFloat(toolUse.input.installmentValue));
                    const owner = OWNERS_VALIDOS.includes(toolUse.input.owner) ? toolUse.input.owner : ownerPadrao;
                    const categoriaFinal = categoriaPorRegra(description) || resolverCategoria(category, categoriasDaSessao);
                    if (!categoriasDaSessao.some(c => normalizarCategoria(c) === normalizarCategoria(categoriaFinal))) {
                        categoriasDaSessao.push(categoriaFinal);
                    }

                    const agora = new Date();
                    const grupoParcelas = new ObjectId().toString(); // liga as parcelas: excluir uma apaga as seguintes
                    const gastosParcelados = [];
                    for (let i = 0; i < installments; i++) {
                        const dataParcela = new Date(agora.getTime());
                        dataParcela.setUTCMonth(dataParcela.getUTCMonth() + i);
                        // A 1ª parcela conta pro mês vigente (igual a um gasto à vista); as seguintes
                        // avançam mês a mês a partir dali — sempre baseado no mês vigente, não na data real.
                        const referenciaParcela = referenciaVigente
                            ? avancarReferencia(referenciaVigente.anoReferencia, referenciaVigente.mesReferencia, i)
                            : await calcularReferencia(dataParcela);
                        gastosParcelados.push({
                            description: installments > 1 ? `${description} (${i + 1}/${installments})` : description,
                            value: installmentValue,
                            owner,
                            category: categoriaFinal,
                            date: dataParaReferencia(referenciaParcela, dataParcela),
                            dataCompra: agora, // a compra parcelada real aconteceu uma vez só, nesta data — igual em todas as parcelas
                            origem: 'chat-claude',
                            ...referenciaParcela,
                            ...(installments > 1 ? { grupoParcelas, parcelaNumero: i + 1, parcelaTotal: installments } : {}),
                        });
                    }
                    const resultParcelado = await individualCollection.insertMany(gastosParcelados);

                    // Cada parcela soma na "Fatura Unique" do SEU próprio mês (ex: parcela 2/10 soma
                    // na fatura de novembro, não na de outubro).
                    let todasAsParcelasSomaram = true;
                    for (const parcela of gastosParcelados) {
                        const ok = await somarFaturaUnique(parcela.anoReferencia, parcela.mesReferencia, parcela.value);
                        await individualCollection.updateOne({ _id: parcela._id }, { $set: { somouNaFatura: ok } });
                        if (!ok) todasAsParcelasSomaram = false;
                    }

                    detalhesItens.push({ tipo: 'gasto_parcelado', insertedIds: resultParcelado.insertedIds, gastos: gastosParcelados, somouNaFatura: todasAsParcelasSomaram });
                    const totalParcelado = (installmentValue * installments).toFixed(2).replace('.', ',');
                    linhasResposta.push(`✅ *${description}* em ${installments}x de R$ ${installmentValue.toFixed(2).replace('.', ',')} (total R$ ${totalParcelado}, ${categoriaFinal}, ${owner})`
                        + (todasAsParcelasSomaram ? '' : ' ⚠️ não achei a "Fatura Unique" em algum desses meses pra somar'));
                }
            }

            if (gastoToolUses.length === 1) {
                acao = detalhesItens[0].tipo;
                detalhes = detalhesItens[0];
                reply = linhasResposta[0];
            } else {
                acao = 'gastos_multiplos';
                detalhes = { itens: detalhesItens };
                reply = `✅ ${detalhesItens.length} gastos registrados:\n${linhasResposta.join('\n')}`;
            }

        } else if (consultaToolUse) {
            const toolUse = consultaToolUse;
            const periodo = toolUse.input.periodo || 'mes_atual';
            const { start, end } = intervaloDoPeriodo(periodo, referenciaVigente);

            const gastos = await individualCollection.find(
                filtroPorPeriodo(periodo, start, end)
            ).sort({ date: -1 }).toArray();

            const resumoPorCategoria = {};
            let total = 0;
            for (const g of gastos) {
                resumoPorCategoria[g.category] = (resumoPorCategoria[g.category] || 0) + g.value;
                total += g.value;
            }

            const segundaResposta = await anthropic.messages.create({
                model: CLAUDE_MODEL,
                max_tokens: 512,
                system: `Você é um assistente financeiro. Responda a pergunta do usuário de forma direta, curta (poucas frases) e em português, com base EXCLUSIVAMENTE nos dados abaixo. Se não houver dados suficientes, diga isso.
Dados do período "${periodo}" (${gastos.length} lançamentos, total R$ ${total.toFixed(2)}):
Resumo por categoria: ${JSON.stringify(resumoPorCategoria)}
Lançamentos individuais: ${JSON.stringify(gastos.map(g => ({ descricao: g.description, valor: g.value, categoria: g.category, dono: g.owner, data: g.dataCompra || g.date })))}`,
                messages: [{ role: 'user', content: message }],
            });

            reply = segundaResposta.content.filter(b => b.type === 'text').map(b => b.text).join('\n');
            acao = 'consulta';
            detalhes = { periodo, total, resumoPorCategoria, quantidade: gastos.length };

        } else if (consultaGeralToolUse) {
            // Pergunta sobre a aba "Geral" (salário/receitas, contas fixas/recorrentes, saldo do mês) —
            // esses dados ficam na transactionsCollection, uma coleção separada da individualCollection
            // (gastos do dia a dia). Antes não tinha ferramenta nenhuma pra isso, então a IA só conseguia
            // responder sobre a aba Individual.
            const toolUse = consultaGeralToolUse;
            const periodo = toolUse.input.periodo === 'mes_anterior' ? 'mes_anterior' : 'mes_atual';
            const { start, end } = intervaloDoPeriodo(periodo, referenciaVigente);
            const anoConsulta = start.getUTCFullYear();
            const mesConsulta = start.getUTCMonth() + 1;

            // Garante que as transações recorrentes desse mês já foram replicadas antes de somar
            // (mesma lógica da rota /api/summary que a tela usa).
            await replicateRecurringTransactions(anoConsulta, mesConsulta);

            const lancamentosGeral = await transactionsCollection.find({ date: { $gte: start, $lt: end } }).toArray();

            let receitas = 0, despesas = 0;
            const despesasPorCategoria = {};
            for (const t of lancamentosGeral) {
                if (t.type === 'RECEITA') {
                    receitas += t.value;
                } else {
                    despesas += t.value;
                    despesasPorCategoria[t.category] = (despesasPorCategoria[t.category] || 0) + t.value;
                }
            }
            const saldoGeral = receitas - despesas;

            const segundaRespostaGeral = await anthropic.messages.create({
                model: CLAUDE_MODEL,
                max_tokens: 512,
                system: `Você é um assistente financeiro. Responda a pergunta do usuário de forma direta, curta (poucas frases) e em português, com base EXCLUSIVAMENTE nos dados abaixo (aba "Geral" do app — salário/receitas e despesas fixas/recorrentes do casal). Se não houver dados suficientes, diga isso.
Dados do mês ${mesConsulta}/${anoConsulta}: Receitas totais R$ ${receitas.toFixed(2)}, Despesas totais R$ ${despesas.toFixed(2)}, Saldo (sobra/déficit) R$ ${saldoGeral.toFixed(2)}.
Despesas por categoria: ${JSON.stringify(despesasPorCategoria)}
Lançamentos: ${JSON.stringify(lancamentosGeral.map(t => ({ descricao: t.description, valor: t.value, tipo: t.type, categoria: t.category, data: t.date })))}`,
                messages: [{ role: 'user', content: message }],
            });

            reply = segundaRespostaGeral.content.filter(b => b.type === 'text').map(b => b.text).join('\n');
            acao = 'consulta_geral';
            detalhes = { periodo, mes: mesConsulta, ano: anoConsulta, receitas, despesas, saldo: saldoGeral, despesasPorCategoria };

        } else {
            reply = primeiraResposta.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
                || "Não entendi bem — pode reformular? Você pode me contar um gasto (ex: \"Monster 12,99\") ou perguntar algo sobre seus gastos.";
        }

        await chatCollection.insertOne({ role: 'assistant', content: reply, action: acao, date: new Date() });

        res.json({ reply, action: acao, detalhes });
    } catch (error) {
        console.error("Erro no chat:", error);
        res.status(500).json({ error: "Erro ao processar mensagem no chat.", detalhe: error.message });
    }
});

app.get('/api/chat/history', async (req, res) => {
    if (!chatCollection) {
        return res.status(503).json({ error: "Servidor indisponível: Conexão DB falhou." });
    }
    const limit = parseInt(req.query.limit) || 50;
    try {
        const mensagens = await chatCollection.find({}).sort({ date: -1 }).limit(limit).toArray();
        res.json(mensagens.reverse());
    } catch (error) {
        res.status(500).json({ error: "Erro ao buscar histórico do chat." });
    }
});


// --- ROTA 4: Edição de Transação (PUT /api/transactions/:id) ---
app.put('/api/transactions/:id', async (req, res) => {
    if (!transactionsCollection) {
        return res.status(503).json({ error: "Servidor indisponível: Conexão DB falhou." });
    }

    const { id } = req.params;
    const { description, value, date, type, category, isRecurrent } = req.body;

    if (!description || !value || !date || !type || !category) {
        return res.status(400).json({ error: "Todos os campos são obrigatórios." });
    }

    // Garante que o ID é um ObjectId válido
    let objectId;
    try {
        objectId = new ObjectId(id);
    } catch (e) {
        return res.status(400).json({ error: "ID de transação inválido." });
    }

    // Converte a data para UTC 
    const dateOnly = date.substring(0, 10);
    const utcDate = new Date(dateOnly + 'T00:00:00Z');

    const updatedFields = {
        description,
        value: parseFloat(value),
        date: utcDate,
        type: type.toUpperCase(),
        category,
        isRecurrent: !!isRecurrent,
    };

    // Objeto para armazenar operações de remoção de campo (unset)
    const unsetFields = {};

    try {
        // 1. Busca a transação antiga para obter o ID ROOT original, se houver
        const oldTransaction = await transactionsCollection.findOne({ _id: objectId });

        if (!oldTransaction) {
            return res.status(404).json({ error: "Transação não encontrada." });
        }

        // 2. Lógica para EDITAR E QUEBRAR A CADEIA DE RECORRÊNCIA
        if (updatedFields.isRecurrent) {

            // Determina qual é o ID ROOT original
            const rootId = oldTransaction.replicatedFromId;

            // Se esta for uma réplica (tem rootId), o modelo ROOT antigo deve ser DESATIVADO
            if (rootId) {
                // 2.1. Desativa o modelo ROOT original para que ele não gere mais réplicas
                await transactionsCollection.updateOne(
                    { _id: rootId },
                    { $set: { isSuperseded: true } }
                );
                console.log(`[Recorrência - Edição] Modelo ROOT antigo ${rootId} desativado (isSuperseded: true).`);

                // 2.2. Deleta TODAS as réplicas futuras (do próximo mês em diante)
                const deleteResult = await transactionsCollection.deleteMany({
                    replicatedFromId: rootId,
                    isRecurrent: true, // réplicas que o usuário editou para "avulsas" são preservadas
                    date: { $gt: utcDate } // Deleta estritamente futuras
                });
                console.log(`[Recorrência - Edição] Deletadas ${deleteResult.deletedCount} réplicas futuras que apontavam para o ROOT antigo.`);

                // 2.3. Transação editada se torna o NOVO ROOT.
                // 💡 CORREÇÃO AQUI: Remove o campo replicatedFromId do documento no banco.
                unsetFields.replicatedFromId = ""; // Usa $unset para remover explicitamente o campo
                delete updatedFields.replicatedFromId; // Remove da operação $set
            } else if (oldTransaction.isRecurrent) {
                // O usuário está editando o ROOT original diretamente.
                // Deletamos apenas as réplicas futuras (do próximo mês em diante)
                const nextMonth = new Date(utcDate.getFullYear(), utcDate.getMonth() + 1, 1);

                const deleteResult = await transactionsCollection.deleteMany({
                    replicatedFromId: oldTransaction._id,
                    isRecurrent: true,
                    date: { $gte: nextMonth }
                });
                console.log(`[Recorrência - Edição] Deletadas ${deleteResult.deletedCount} réplicas futuras do ROOT original.`);
            }

        } else {
            // Se isRecurrent se tornou FALSE: o usuário está editando só ESTE lançamento (ex:
            // "esse mês meu salário veio mais alto"), não mexendo na recorrência em si. Os meses
            // futuros que já existiam são mantidos.
            if (oldTransaction.replicatedFromId) {
                // Era uma réplica: MANTÉM o vínculo com o modelo (replicatedFromId). É ele que marca este mês
                // como "já preenchido" pra recorrência. Antes o vínculo era removido, o mês ficava "vazio" e
                // a cobrança original era gerada de novo ao reabrir o mês: uma linha duplicada, que ao ser
                // excluída voltava a ser gerada.
            } else if (oldTransaction.isRecurrent) {
                // Era o modelo (ROOT) original: vira avulso e deixa de gerar novos meses.
                unsetFields.isSuperseded = "";
                delete updatedFields.isSuperseded;
            }
        }

        // 3. Executa a atualização do documento (incluindo as operações $set e $unset)
        const updateOperations = { $set: updatedFields };
        if (Object.keys(unsetFields).length > 0) {
            updateOperations.$unset = unsetFields;
        }

        const result = await transactionsCollection.updateOne(
            { _id: objectId },
            updateOperations
        );

        if (result.matchedCount === 0) {
            return res.status(404).json({ error: "Transação não encontrada após a busca inicial." });
        }

        res.json({
            message: "Transação atualizada com sucesso. A cadeia de recorrência foi ajustada a partir desta data.",
            modifiedCount: result.modifiedCount
        });

    } catch (error) {
        console.error("Erro ao atualizar transação:", error);
        res.status(500).json({ error: "Erro interno do servidor ao atualizar a transação." });
    }
});


// --- ROTA 5: Exclusão de Transação (DELETE /api/transactions/:id) ---
app.delete('/api/transactions/:id', async (req, res) => {
    if (!transactionsCollection) {
        return res.status(503).json({ error: "Servidor indisponível: Conexão DB falhou." });
    }

    const { id } = req.params;

    // Garante que o ID é um ObjectId válido
    let objectId;
    try {
        objectId = new ObjectId(id);
    } catch (e) {
        return res.status(400).json({ error: "ID de transação inválido." });
    }

    try {
        // 1. Busca a transação antes de deletar
        const transaction = await transactionsCollection.findOne({ _id: objectId });

        if (!transaction) {
            return res.status(404).json({ error: "Transação não encontrada." });
        }

        // 2. Lógica para DELETAR E QUEBRAR A CADEIA DE RECORRÊNCIA
        let deletedFutureCount = 0;

        if (transaction.isRecurrent) {
            const rootId = transaction.replicatedFromId || transaction._id;

            // Deleta todas as réplicas futuras (do mês seguinte ao mês deletado em diante)
            const nextMonth = new Date(transaction.date.getFullYear(), transaction.date.getMonth() + 1, 1);

            const deleteFutureResult = await transactionsCollection.deleteMany({
                $or: [
                    { replicatedFromId: rootId, isRecurrent: true, date: { $gte: nextMonth } },
                    { _id: rootId, date: { $gte: nextMonth } } // Cobre o caso do ROOT ser deletado
                ]
            });
            deletedFutureCount = deleteFutureResult.deletedCount;

            console.log(`[Recorrência - Exclusão] Deletadas ${deletedFutureCount} réplicas futuras para o ROOT: ${rootId}`);

            // 💡 NOVO: Se o item deletado for uma réplica, o ROOT original deve ser reativado
            // e a recorrência ENCERRADA a partir do mês excluído. Sem esse marcador, o modelo continuava
            // ativo e gerava a cobrança excluída de novo na próxima vez que o mês fosse aberto.
            if (transaction.replicatedFromId) {
                const inicioDoMes = new Date(Date.UTC(transaction.date.getUTCFullYear(), transaction.date.getUTCMonth(), 1));
                await transactionsCollection.updateOne(
                    { _id: transaction.replicatedFromId },
                    {
                        $unset: { isSuperseded: "" }, // Remove a flag
                        $set: { recorrenciaEncerradaEm: inicioDoMes },
                    }
                );
            }
        }

        // Réplica que o usuário tinha editado para "não recorrente" (mantém o vínculo com o modelo): excluir
        // só ela não encerra a série, mas o mês precisa ser pulado, senão a cobrança original seria gerada de novo.
        if (!transaction.isRecurrent && transaction.replicatedFromId) {
            const inicioDoMes = new Date(Date.UTC(transaction.date.getUTCFullYear(), transaction.date.getUTCMonth(), 1));
            await transactionsCollection.updateOne(
                { _id: transaction.replicatedFromId },
                { $addToSet: { mesesIgnorados: inicioDoMes } }
            );
        }

        // 3. Deleta a transação atual
        const result = await transactionsCollection.deleteOne({ _id: objectId });

        if (result.deletedCount === 0) {
            return res.status(404).json({ error: "Transação não encontrada durante a exclusão." });
        }

        res.json({
            message: "Transação excluída com sucesso.",
            deletedCount: result.deletedCount,
            deletedFutureCount: deletedFutureCount
        });

    } catch (error) {
        console.error("Erro ao excluir transação:", error);
        res.status(500).json({ error: "Erro interno do servidor ao excluir a transação." });
    }
});


// --- ROTA 6: Extrato Mensal Detalhado (GET /api/transactions/monthly-list) ---
app.get('/api/transactions/monthly-list', async (req, res) => {
    // ... (código resumido, não alterado) ...
    if (!transactionsCollection) {
        return res.status(503).json({ error: "Servidor indisponível: Conexão DB falhou." });
    }

    const { year, month } = req.query;
    if (!year || !month) {
        return res.status(400).json({ error: "Parâmetros 'year' e 'month' (numéricos) são obrigatórios." });
    }

    const y = parseInt(year);
    const m = parseInt(month);

    // Opcional: Checa e cria transações recorrentes (agora sincronizado)
    await replicateRecurringTransactions(y, m);

    // 🌟 CORREÇÃO DE DATA: Filtro do Extrato (monthly-list)
    const startDate = new Date(Date.UTC(y, m - 1, 1));
    const endDate = new Date(Date.UTC(y, m, 1));

    try {
        const transactions = await transactionsCollection.find({
            date: { $gte: startDate, $lt: endDate }, // Filtro exato para o mês
        })
            .sort({ date: 1 })
            .toArray();

        res.json({
            month: m,
            year: y,
            transactions: transactions,
        });

    } catch (error) {
        console.error("Erro ao buscar a lista de transações:", error);
        res.status(500).json({ error: "Erro interno do servidor ao buscar extrato." });
    }
});


// --- ROTA 7: LIMPAR TODO O BANCO DE DADOS (DELETE /api/data/clean) ---
app.delete('/api/data/clean', async (req, res) => {
    if (!transactionsCollection) {
        return res.status(503).json({ error: "Servidor indisponível: Conexão DB falhou." });
    }

    if (req.query.confirm !== 'I_AM_SURE') {
        return res.status(400).json({
            error: "Confirmação necessária. Use o parâmetro ?confirm=I_AM_SURE na URL para limpar o banco."
        });
    }

    try {
        const result = await transactionsCollection.deleteMany({});
        res.json({
            message: "Banco de dados limpo com sucesso.",
            deletedCount: result.deletedCount,
        });

    } catch (error) {
        console.error("Erro ao limpar o banco de dados:", error);
        res.status(500).json({ error: "Erro interno do servidor ao limpar o DB." });
    }
});