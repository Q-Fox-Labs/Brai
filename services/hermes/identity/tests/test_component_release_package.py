# ABOUTME: Проверяет, что delivery включает фактическую Python closure нового ingress.
# ABOUTME: Использует существующий упаковщик и только временный synthetic root.
import json
import importlib.util
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[4]
COMPONENT = ROOT/'services/hermes/component.json'
PREFIX = 'services/hermes/identity/'
REQUIRED = {PREFIX + name for name in ('ordinary_admission.py','profile_release.py',
            'transport_inbox.py','update_inbox.py','release-contract.json')}
PROJECT_ENTRYPOINTS = {PREFIX + name for name in (
    'development_claim.py', 'development_runner.py', 'project_execution_command.py',
    'project_compose_engine.py', 'project_publication_edge.py', 'storage_managed.py', 'storage_project_file.py',
)}
PROJECT_MODULES = {PREFIX + name for name in (
    'development.py', 'development_decisions.py', 'development_interactions.py', 'development_telegram.py',
    'project_ports.py', 'project_execution.py', 'project_execution_product.py', 'project_file_delivery.py',
    'project_compose.py', 'project_compose_archive.py', 'project_compose_runtime.py',
    'project_compose_spec.py', 'project_publication.py', 'storage_cleanup.py', 'storage_selection.py',
    'storage-delete.mjs',
)}
CHECKS = {PREFIX + 'tests/' + name for name in ('test_ordinary_admission.py','test_ordinary_batches.py',
          'test_ordinary_boundaries.py','test_ordinary_uds_root.py','test_profile_release.py',
          'test_release_contract.py','test_transport_inbox.py','test_update_inbox.py',
          'test_component_release_package.py','ordinary_uds_proof.py','test_ordinary_uds_proof.py')}
FIXTURES = {PREFIX + 'tests/fixtures/ordinary_release/plugins/platforms/telegram/' + name for name in
            ('adapter.py','telegram_held_inbound.py','update_admission.py')}


class ReleasePackageTest(unittest.TestCase):
    def test_video_note_runtime_contains_renderer_and_image(self):
        """Поставленный renderer получает свой скрипт и исходное изображение."""
        component = json.loads(COMPONENT.read_text())
        required = {'services/hermes/files/video_note.py',
                    'services/hermes/identity/avatar/talking_orange.py',
                    'services/hermes/identity/avatar/orange.png'}
        self.assertTrue(required <= set(component['inputs']['runtime']))
        self.assertTrue(required <= set(component['delivery']['files']))
        self.assertTrue(all((ROOT / name).is_file() for name in required))

    def test_runtime_read_module_is_delivered_and_importable_from_package(self):
        """Установленный адаптер получает тот же opener, что проверялся из исходников."""
        component=json.loads(COMPONENT.read_text())
        module='services/hermes/files/runtime_reads.py'
        self.assertIn(module,component['inputs']['runtime'])
        self.assertIn(module,component['delivery']['files'])
        self.assertIn('services/hermes/files/tests/test_runtime_reads.py',component['inputs']['checks'])
        self.assertIn('services/hermes/tests/runtime-reads.test.mjs',component['inputs']['checks'])
        files=[path for path in component['delivery']['files']
               if path.startswith('services/hermes/files/') and path.endswith('.py')]
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory)
            for path in files:
                dest=root/path;dest.parent.mkdir(parents=True,exist_ok=True)
                shutil.copyfile(ROOT/path,dest)
            script='''const {packageComponent}=await import(process.argv[1]);
const component={id:'hermes-runtime-reads-proof',directory:'services/hermes',
 delivery:{kind:'ready-files',files:JSON.parse(process.argv[3]),entrypoints:[],smokeImports:[]},npm:{workspaces:[]}};
const result=await packageComponent(process.argv[2],component,'tmp/out');
process.stdout.write(result.path);'''
            built=subprocess.run(['node','--input-type=module','-e',script,
                (ROOT/'deploy/components/package-runtime.mjs').as_uri(),str(root),json.dumps(files)],
                check=True,text=True,capture_output=True)
            artifact=Path(built.stdout)
            env={**os.environ,'PYTHONPATH':str(artifact/'services/hermes'),'PYTHONDONTWRITEBYTECODE':'1'}
            subprocess.run([sys.executable,'-B','-c',
                'from files import native,runtime_reads; '
                'assert callable(native.before_tool) and callable(runtime_reads.open_source); '
                'assert "cache/spillover" in runtime_reads.READ_DIRECTORIES'],
                cwd=root,env=env,check=True,capture_output=True,text=True)
            self.assertEqual((artifact/module).read_bytes(),(ROOT/module).read_bytes())

    def test_system_instructions_and_all_public_skills_are_packaged_and_fingerprinted(self):
        component=json.loads(COMPONENT.read_text())
        skill_root='docs/user-agent/instructions/hermes/skills'
        workflow_root='docs/user-agent/instructions/skills/brai-task-workflows'
        self.assertIn(skill_root,component['delivery']['files'])
        self.assertIn(workflow_root,component['delivery']['files'])
        spec=importlib.util.spec_from_file_location('hermes_instruction_contract',ROOT/PREFIX/'instructions.py')
        contract=importlib.util.module_from_spec(spec);spec.loader.exec_module(contract)
        mandatory={'docs/user-agent/instructions/context.md',
                   *('docs/user-agent/instructions/hermes/'+name for name in contract.FILES if name!='context.md'),
                   skill_root+'/'+contract.SKILL}
        tracked=subprocess.run(['git','-C',str(ROOT),'ls-files','-z','--',skill_root,workflow_root],check=True,capture_output=True).stdout
        skills={name.decode() for name in tracked.split(b'\0') if name}
        self.assertIn(skill_root+'/'+contract.SKILL,skills)
        graph=(ROOT/'deploy/components/graph.mjs').as_uri()
        query="const {expand}=await import(process.argv[1]);console.log(JSON.stringify(expand(process.argv[2],JSON.parse(process.argv[3]))));"
        expanded=subprocess.run(['node','--input-type=module','-e',query,graph,str(ROOT),json.dumps(component['inputs']['runtime'])],
                                check=True,text=True,capture_output=True)
        self.assertTrue((skills | mandatory) <= set(json.loads(expanded.stdout)))
        required_files=sorted(mandatory-{skill_root+'/'+contract.SKILL})
        self.assertTrue(set(required_files) <= set(component['delivery']['files']))
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory)
            shutil.copytree(ROOT/skill_root,root/skill_root)
            shutil.copytree(ROOT/workflow_root,root/workflow_root)
            for path in required_files:
                dest=root/path;dest.parent.mkdir(parents=True,exist_ok=True);shutil.copyfile(ROOT/path,dest)
            script='''const {packageComponent}=await import(process.argv[1]);
const component={id:'hermes-instructions-proof',directory:'services/hermes',
 delivery:{kind:'ready-files',files:JSON.parse(process.argv[3]),entrypoints:[],smokeImports:[]},npm:{workspaces:[]}};
const result=await packageComponent(process.argv[2],component,'tmp/out');
process.stdout.write(JSON.stringify({path:result.path,files:result.files}));'''
            built=subprocess.run(['node','--input-type=module','-e',script,(ROOT/'deploy/components/package-runtime.mjs').as_uri(),
                                  str(root),json.dumps([skill_root,workflow_root,*required_files])],check=True,text=True,capture_output=True)
            result=json.loads(built.stdout);files={row['path'] for row in result['files']}
            self.assertTrue((skills | mandatory) <= files)
            self.assertFalse(any('usercustom' in path.split('/') for path in files))
            for path in skills | mandatory:
                self.assertEqual((Path(result['path'])/path).read_bytes(),(ROOT/path).read_bytes(),path)
            for path in mandatory:
                self.assertGreater((Path(result['path'])/path).stat().st_size,0,path)

    def test_real_packager_delivers_importable_factory_closure_and_contract(self):
        component=json.loads(COMPONENT.read_text())
        required = REQUIRED | PROJECT_ENTRYPOINTS | PROJECT_MODULES
        self.assertTrue(required <= set(component['inputs']['runtime']))
        self.assertTrue(required <= set(component['delivery']['files']))
        self.assertTrue(PROJECT_ENTRYPOINTS <= set(component['executableSources']))
        self.assertTrue(PROJECT_ENTRYPOINTS <= set(component['delivery']['entrypoints']))
        self.assertTrue((CHECKS | FIXTURES) <= set(component['inputs']['checks']))
        identity=[path for path in component['delivery']['files'] if path.startswith(PREFIX)]
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory)
            for path in identity:
                dest=root/path;dest.parent.mkdir(parents=True,exist_ok=True)
                shutil.copyfile(ROOT/path,dest)
            packager=(ROOT/'deploy/components/package-runtime.mjs').as_uri()
            script='''const {packageComponent}=await import(process.argv[1]);
const root=process.argv[2], files=JSON.parse(process.argv[3]);
const component={id:'hermes-proof',directory:'services/hermes',
 delivery:{kind:'ready-files',files,entrypoints:[],smokeImports:[]},npm:{workspaces:[]}};
const result=await packageComponent(root,component,'tmp/out');
process.stdout.write(result.path);'''
            built=subprocess.run(['node','--input-type=module','-e',script,packager,str(root),json.dumps(identity)],
                                 check=True,text=True,capture_output=True)
            artifact=Path(built.stdout)
            env={**os.environ,'PYTHONPATH':str(artifact/'services/hermes'),'PYTHONDONTWRITEBYTECODE':'1'}
            subprocess.run([sys.executable,'-B','-c',
                'from identity import native_ingress,ordinary_admission,profile_release,transport_inbox,update_inbox; '
                'from identity import development_claim,development_runner,project_ports,project_execution_command; '
                'from identity import project_compose_engine,project_publication_edge,storage_cleanup,storage_managed; '
                'from identity import project_execution_product,project_file_delivery,storage_project_file; '
                'native_ingress._verify_release_contract()'],cwd=root,env=env,check=True,capture_output=True,text=True)
            for path in REQUIRED:
                self.assertTrue((artifact/path).is_file(),path)
