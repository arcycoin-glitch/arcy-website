'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {measure}=require('../scripts/radar-prospective.cjs');
const snap=(day,version,price,extra={})=>{
 const asOf=new Date(Date.UTC(2026,10,day)).toISOString();
 return {generatedAt:asOf,sections:{arc:{status:'BUILT',asOf,
  rows:[{chainId:5042,address:'0x1',pool:'0x2',priceUsd:price,opportunity:{researchRank:{version}}}],...extra}}};
};
test('prospective marks stay within exact ranking version and pool',()=>{
 const result=measure([snap(1,'v3',1),snap(8,'v4',40),snap(9,'v3',2),snap(15,'v3',3)]);
 assert.equal(result['arc:v3'].find(x=>x.days===7).state,'WINDOW_MISSING');
 assert.equal(result['arc:v3'].find(x=>x.days===14).markReturnPct,200);
 assert.equal(result['arc:v4'].find(x=>x.days===7).state,'UNMATURED');
});
