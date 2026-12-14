import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { addDays, format, parseISO } from 'date-fns';
import { findFirstEmptySlot, normalizeSlots } from '@/lib/assignment-utils';
import { requireAdmin } from '@/lib/auth';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    const denied = await requireAdmin(req);
    if (denied) return denied;

    try {
        const { id: account_id } = await params;
        const body = await req.json();
        const {
            order_id,
            order_number,
            slot_number,
            tidal_password,
            tidal_id,
            type,
            // Manual creation fields
            buyer_name, buyer_phone, buyer_email, start_date, end_date, amount, period_months, memo
        } = body;

        let targetOrderId = order_id;
        let finalOrderNumber = order_number;
        let finalStartDate = start_date;
        let finalEndDate = end_date;

        // 1. If no order_id, create a MANUAL order
        if (!targetOrderId && (buyer_name || buyer_email)) {
            const { data: acc } = await supabaseAdmin.from('tidal_accounts').select('product_id').eq('id', account_id).single();

            let targetProductId = null;
            let targetPlanId = null;

            if (acc?.product_id) {
                targetProductId = acc.product_id;
                const { data: plan } = await supabaseAdmin
                    .from('product_plans')
                    .select('id, duration_months')
                    .eq('product_id', targetProductId)
                    .limit(1)
                    .single();

                if (plan) {
                    targetPlanId = plan.id;
                    const durationMonths = plan.duration_months || 1;
                    const now = new Date();
                    finalStartDate = finalStartDate || format(now, 'yyyy-MM-dd');
                    finalEndDate = finalEndDate || format(addDays(parseISO(finalStartDate), durationMonths * 30), 'yyyy-MM-dd');
                }
            }

            const { data: createdOrder, error: createError } = await supabaseAdmin
                .from('orders')
                .insert([{
                    user_id: null,
                    product_id: targetProductId,
                    plan_id: targetPlanId,
                    payment_status: 'paid',
                    assignment_status: 'waiting',
                    buyer_name: buyer_name || '',
                    buyer_phone: buyer_phone || '',
                    buyer_email: buyer_email || '',
                    amount: amount !== undefined ? amount : 0,
                    is_guest: true
                }])
                .select()
                .single();

            if (createError) throw createError;
            targetOrderId = createdOrder.id;
            finalOrderNumber = createdOrder.order_number;
        }

        if (!targetOrderId) {
            return NextResponse.json({ error: 'Order ID or User Details required' }, { status: 400 });
        }

        let finalBuyerName = buyer_name;
        let finalBuyerPhone = buyer_phone;
        let finalBuyerEmail = buyer_email;

        // Fetch order details if needed
        const { data: ord } = await supabaseAdmin
            .from('orders')
            .select(`
                order_number, 
                buyer_name, 
                buyer_phone, 
                buyer_email, 
                created_at, 
                product_plans ( duration_months )
            `)
            .eq('id', targetOrderId)
            .single();

        if (ord) {
            if (!finalOrderNumber) finalOrderNumber = ord.order_number;
            if (!finalBuyerName) finalBuyerName = ord.buyer_name;
            if (!finalBuyerPhone) finalBuyerPhone = ord.buyer_phone;
            if (!finalBuyerEmail) finalBuyerEmail = ord.buyer_email;

            const orderDate = ord.created_at ? new Date(ord.created_at) : new Date();
            finalStartDate = finalStartDate || format(orderDate, 'yyyy-MM-dd');
            const durationMonths = (ord.product_plans as { duration_months?: number } | null)?.duration_months || 1;
            finalEndDate = finalEndDate || format(addDays(parseISO(finalStartDate), durationMonths * 30), 'yyyy-MM-dd');
        }

        const assignmentTable = 'tidal_assignments';

        // 2. Determine Slot Number and Type
        let finalSlotNumber = slot_number;
        let finalType = type;

        // Fetch current assignments to determine next slot or validate existing
        const { data: currentAssignments, error: fetchError } = await supabaseAdmin
            .from(assignmentTable)
            .select('id, slot_number, type, is_active, is_deleted, order_id, buyer_email, buyer_name, tidal_password, tidal_id, buyer_phone, memo')
            .eq('account_id', account_id)
            .order('slot_number', { ascending: true });

        if (fetchError) throw fetchError;

        if (finalSlotNumber === undefined || finalSlotNumber === null) {
            // 슬롯 번호는 고정이므로 중간이 비어 있을 수 있다. 개수로 다음 번호를 정하면
            // 이미 쓰는 번호와 충돌하므로, 비어 있는 가장 작은 번호를 찾아 그 자리를 채운다.
            finalSlotNumber = findFirstEmptySlot(currentAssignments);
        }

        if (!finalType) {
            if (finalSlotNumber === 0) {
                finalType = 'master';
            } else {
                finalType = 'user';
            }
        }

        // 3. Check for existing at this slot.
        //    삭제된 행은 재사용하지 않는다. 유니크 인덱스가 부분 인덱스(삭제 행 제외)라서
        //    같은 슬롯에 새 행을 insert할 수 있고, 덮어쓰면 삭제내역이 사라진다.
        const existingAssignment = currentAssignments?.find(
            a => a.slot_number === finalSlotNumber && a.is_deleted !== true
        );

        if (existingAssignment) {
            const { data: targetOrder } = await supabaseAdmin
                .from('orders')
                .select('related_order_id, order_type, buyer_email, buyer_name')
                .eq('id', targetOrderId)
                .single();

            const isSameOrder = targetOrderId === existingAssignment?.order_id;
            const isExtensionOfExisting = targetOrder?.related_order_id === existingAssignment?.order_id;
            const isBuyerMatch = targetOrder?.order_type === 'EXT' &&
                ((targetOrder.buyer_email && targetOrder.buyer_email === existingAssignment?.buyer_email) ||
                    (targetOrder.buyer_name && targetOrder.buyer_name === existingAssignment?.buyer_name));

            if (!isSameOrder && !isExtensionOfExisting && !isBuyerMatch) {
                return NextResponse.json({
                    error: `선택하신 슬롯(${finalSlotNumber + 1}번)은 이미 다른 주문이 점유하고 있습니다.`
                }, { status: 409 });
            }

            const updatePayload: Record<string, string | number | boolean | null | undefined> = {
                order_number: finalOrderNumber,
                tidal_password: tidal_password || existingAssignment?.tidal_password,
                tidal_id: tidal_id || existingAssignment?.tidal_id,
                type: finalType || existingAssignment?.type,
                buyer_name: finalBuyerName || existingAssignment?.buyer_name,
                buyer_phone: finalBuyerPhone || existingAssignment?.buyer_phone,
                buyer_email: finalBuyerEmail || existingAssignment?.buyer_email,
                start_date: finalStartDate,
                end_date: end_date || finalEndDate,
                amount: amount !== undefined ? amount : (existingAssignment as { amount?: number })?.amount,
                period_months: period_months !== undefined ? period_months : (existingAssignment as { period_months?: number })?.period_months,
                memo: memo !== undefined ? memo : (existingAssignment as { memo?: string })?.memo,
                is_deleted: false,
                is_active: true
            };

            updatePayload.order_id = targetOrderId;

            const { error: updateError } = await supabaseAdmin
                .from(assignmentTable)
                .update(updatePayload)
                .eq('id', existingAssignment?.id);

            if (updateError) throw updateError;
        } else {
            // 정원 초과 방지: 신규 배정은 정원(max_slots) 안에서만 생성한다.
            // (초과를 허용하면 slot_number가 정원 밖으로 밀려 관리자 화면에서 누락된다)
            const { data: account, error: accountError } = await supabaseAdmin
                .from('tidal_accounts')
                .select('max_slots')
                .eq('id', account_id)
                .single();

            if (accountError) throw accountError;

            const activeCount = currentAssignments?.filter(a => !a.is_deleted && a.is_active !== false).length ?? 0;
            if (activeCount >= account.max_slots) {
                return NextResponse.json(
                    { error: `슬롯 부족 (${activeCount}/${account.max_slots}) — 정원을 늘리거나 기존 배정을 정리해주세요.` },
                    { status: 400 }
                );
            }
            if (finalSlotNumber >= account.max_slots) {
                return NextResponse.json(
                    { error: `정원(${account.max_slots}개)을 벗어난 슬롯 번호입니다.` },
                    { status: 400 }
                );
            }

            const insertPayload: Record<string, string | number | boolean | null | undefined> = {
                order_number: finalOrderNumber,
                account_id: account_id,
                slot_number: finalSlotNumber,
                tidal_password: tidal_password,
                tidal_id: tidal_id || null,
                type: finalType,
                buyer_name: finalBuyerName || null,
                buyer_phone: finalBuyerPhone || null,
                buyer_email: finalBuyerEmail || null,
                start_date: finalStartDate,
                end_date: finalEndDate,
                amount: amount || 0,
                period_months: period_months || 0,
                memo: memo || null
            };

            insertPayload.order_id = targetOrderId;

            // Check if this tidal_id already exists (even if deleted) across ALL tables to avoid unique constraint 23505
            if (tidal_id) {
                const cleanedId = tidal_id.trim();
                console.log(`[DEBUG] Checking duplication for cleanedId: ${cleanedId}`);

                // Check unified table
                const tables = ['tidal_assignments'];
                let activeExisting = null;
                let deletedExisting = null;
                let foundTable = '';

                for (const table of tables) {
                    const { data: list } = await supabaseAdmin
                        .from(table)
                        .select('id, is_deleted, account_id, slot_number')
                        .ilike('tidal_id', cleanedId); // Case-insensitive search

                    const active = list?.find(item => !item.is_deleted);
                    if (active) {
                        activeExisting = active;
                        foundTable = table;
                        break;
                    }
                    if (!deletedExisting) {
                        deletedExisting = list?.find(item => item.is_deleted);
                        if (deletedExisting) foundTable = table;
                    }
                }

                if (activeExisting) {
                    console.warn(`[DEBUG] Active tidal_id found in table: ${foundTable}, account: ${activeExisting.account_id}, slot: ${activeExisting.slot_number}`);
                    return NextResponse.json({ 
                        error: `이미 다른 곳에서 사용 중인 Tidal ID입니다. (위치: Tidal 계정 ${activeExisting.account_id}, 슬롯 ${activeExisting.slot_number + 1})` 
                    }, { status: 409 });
                }
                
                if (deletedExisting && foundTable === assignmentTable) {
                    console.log(`[DEBUG] Deleted tidal_id found in SAME table, reusing record ID: ${deletedExisting.id}`);
                    const { error: moveError } = await supabaseAdmin
                        .from(assignmentTable)
                        .update({
                            ...insertPayload,
                            is_deleted: false,
                            is_active: true
                        })
                        .eq('id', deletedExisting.id);

                    if (moveError) throw moveError;
                } else {
                    const { error: insertError } = await supabaseAdmin
                        .from(assignmentTable)
                        .insert([insertPayload]);
                    if (insertError) throw insertError;
                }
            } else {
                const { error: insertError } = await supabaseAdmin
                    .from(assignmentTable)
                    .insert([insertPayload]);
                if (insertError) throw insertError;
            }
        }

        // Sync Used Slots
        // 마스터 표시/사용 슬롯 수 정리 (1번 슬롯에 배정되면 그 배정이 마스터가 된다)
        await normalizeSlots(account_id, assignmentTable, 'tidal_accounts');

        // Update Order Status (But NOT start_date/end_date on order table)
        await supabaseAdmin
            .from('orders')
            .update({
                assignment_status: 'assigned',
                assigned_at: new Date().toISOString()
            })
            .eq('id', targetOrderId);

        return NextResponse.json({ success: true });

    } catch (error) {
        console.error('Assign Error Detail:', error);
        const err = error as { code?: string; message: string };
        if (err.code === '23505') {
            return NextResponse.json({ 
                error: `서버 내부 제약 조건으로 인해 배정할 수 없습니다. (중복된 데이터가 존재하는 것으로 보입니다: ${err.message})` 
            }, { status: 409 });
        }
        return NextResponse.json({ error: err.message || '알 수 없는 오류가 발생했습니다.' }, { status: 500 });
    }
}
