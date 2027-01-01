from pathlib import Path
import json,sys
source, out = map(Path, sys.argv[1:])
out.mkdir()
def read(f):
    b=f.read_bytes()
    assert b[:8] == b'TRNSRTS\0'
    end=12+int.from_bytes(b[8:12],'big')
    return b[:8],json.loads(b[12:end]), b[end:]
def nodes(n):
    yield n
    for child in n.get('children',[]): yield from nodes(child)
for ext in ('inx','inp'):
    magic,d,tail=read(source/f'stella.{ext}')
    root=d['nodes']
    params=d['param']
    yaw=next(p for p in params if p['name']=='ParamAngleX')
    target=next(n['uuid'] for n in nodes(root) if n['type']=='Part' and 'hair' in n['name'].lower())
    mover,pendulum,swing=901,902,903
    assert {mover,pendulum,swing}.isdisjoint({n['uuid'] for n in nodes(root)} | {p['uuid'] for p in params})
    def node(uid,name,kind):
        return dict(uuid=uid,name=name,type=kind,enabled=True,zsort=0.0,lockToRoot=False,pinToMesh=False,
            transform=dict(trans=[0.0,0.0,0.0],rot=[0.0,0.0,0.0],scale=[1.0,1.0]),children=[])
    def binding(uid,coords):
        return dict(node=uid,param_name='transform.t.x',interpolate_mode='Linear',values=coords,isSet=[[True]*len(r) for r in coords])
    drive=node(mover,'R9 QA physics drive','Node')
    spring=node(pendulum,'R9 QA native pendulum','SimplePhysics')
    spring.update(param=swing,model_type='Pendulum',map_mode='XY',gravity=1.0,length=70.0,frequency=1.0,angle_damping=0.5,length_damping=0.5,output_scale=[1.0,1.0],local_only=False)
    drive['children'].append(spring)
    root['children'].append(drive)
    yaw['bindings'].append(binding(mover,[[150*(2*x-1)] for x in yaw['axis_points'][0]]))
    params.append(dict(uuid=swing,name='R9 QA pendulum output',is_vec2=True,min=[-2.0,-2.0],max=[2.0,2.0],defaults=[0.0,0.0],
        axis_points=[[0.0,0.5,1.0],[0.0,1.0]],merge_mode='Additive',bindings=[binding(target,[[-28.0,-28.0],[0.0,0.0],[28.0,28.0]])]))
    raw=json.dumps(d,ensure_ascii=False,separators=(',',':')).encode()
    (out/f'stella-native.{ext}').write_bytes(magic+len(raw).to_bytes(4,'big')+raw+tail)
