# ABOUTME: Проверяет отдельный допуск двух эталонных запросов в operator-маршруте.
# ABOUTME: Использует синтетические UID, PNG, каталог и модельный ответ; секреты не требуются.
import hashlib
import json
from pathlib import Path
import os
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

from identity import intake_fixture_egress as gate
from identity import intake_vision as vision
from test_intake_vision import png

SAMPLE_TEXT = 'Синтетический пример. На складе семь зелёных кубиков. Отправка в пятницу.'


class ScopedGate(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.scope = dict(uid=62012, generation=0, runId='10000000-0000-4000-a000-000000000000',
            userId='synthetic-owner',profileId='synthetic-profile',sourceSha='0'*40)
        self.identity = (1,1)
        self.lease = self.enterContext(patch.object(gate,'enrollment',return_value=(self.identity,self.scope)))
        self.enterContext(patch.object(gate,'STANDS',self.root))
        self.enterContext(patch.object(gate,'SCOPE',self.root/'enrollment'))
        self.enterContext(patch.object(gate,'ensure_directory'))
        self.registry = {'version':1,'profiles':{str(self.scope['uid']):{
            'userId':self.scope['userId'],'profileId':self.scope['profileId'],'generation':0,'role':'user',
            'status':'active','telegramId':'20001','home':str(self.root/self.scope['runId']/'workflow'/'p-62012')}}}
        def read(path):
            return self.scope if path.name == 'workflow-started.json' else self.registry
        self.live = {'version':1,'profiles':{}}
        self.enterContext(patch.dict(os.environ, BRAI_INTAKE_FIXTURE_SOURCE_SHA='0' * 40))
        self.session = gate.Fixture(62012,read,lambda:self.live, AsyncMock())

    def test_fixed_image_and_summary_only_once(self):
        body = vision.request_body(png(),'image/png')
        self.assertTrue(self.session.registry()['profiles'])
        for bad in (dict(uid=62013),dict(target='/other'),dict(method='GET'),dict(body=body+b' ')):
            args = dict(uid=62012,method='POST',target='/model/v1/responses',body=body)
            self.assertFalse(self.session.claim(**{**args,**bad}))
        self.assertTrue(self.session.claim(62012,'POST','/model/v1/responses',body))
        self.assertFalse(self.session.claim(62012,'POST','/model/v1/responses',body))
        material = [{'kind':'original','artifactId':None,'text':SAMPLE_TEXT}]
        material_hash = hashlib.sha256(json.dumps(material,sort_keys=True,ensure_ascii=False,separators=(',',':')).encode()).hexdigest()
        def intercept(files,owner,profile_id,generation,operation_id,key,prefix,prepare,render):
            body = prepare(True)
            self.assertTrue(self.session.claim(62012,'POST','/model/v1/responses',body))
            self.assertFalse(self.session.claim(62012,'POST','/model/v1/responses',body))
        with patch.object(vision,'run_once',side_effect=intercept):
            vision.summarize(None,owner='synthetic',profileId=self.scope['runId'],profileGeneration=0,
                operationId=self.scope['runId'],materialHash=material_hash,material=material)

    def test_revoke_replaced_lease_wrong_profile_or_collision(self):
        self.live['profiles']['62012']={}
        with self.assertRaises(ValueError):
            self.session.registry()
        self.live['profiles'].clear()
        self.lease.return_value=((1,2),self.scope)
        with self.assertRaises(ValueError):
            self.session.registry()
        self.lease.return_value=(self.identity,self.scope)
        self.registry['profiles']['62012']['role']='guest'
        with self.assertRaises(ValueError):
            self.session.registry()
